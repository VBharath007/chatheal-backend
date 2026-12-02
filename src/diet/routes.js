import { Router } from 'express';
import { care, estimateMacros, planTargetsForDate } from './care.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import unzipper from 'unzipper';
import { db } from '../database/client.js';
import { repo } from '../repositories/portal.repository.js';
import { admin } from '../middleware/auth.js';
import { ensure } from '../shared/errors.js';
import { date } from '../shared/schemas.js';
import { scanFoodWithNutriScan, lookupFoodWithNutriScan, isNutriScanAvailable } from './nutriscan.js';
import { ensureBuiltInDietCategories, syncAllUnassignedDietMembers } from './categories.js';
export const diet = Router();
export const days = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
export const todayIST = () => new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata'}).format(new Date());
const weekday = d => (new Date(d+'T00:00:00Z').getUTCDay()+6)%7;
const addDays = (d,n) => new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const cellText = c => c.value == null || (c.isMerged && c.master.value == null) ? '' : c.text;
const text = z.string().trim().min(1).max(2000);
const item = z.object({id:z.string().min(1).max(100),day:z.number().int().min(0).max(6),meal:text,food:text,planned:z.string().max(500),source:z.string().max(6000)});
const planSchema = z.object({category_id:text,week:date.refine(d=>weekday(d)===0,'Choose a Monday'),title:z.string().trim().min(1).max(150),items:z.array(item).min(1).max(500)}).refine(p=>new Set(p.items.map(i=>i.id)).size===p.items.length,'Duplicate item IDs');
db.exec(`CREATE TABLE IF NOT EXISTS diet_categories(id TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS diet_members(user_id TEXT PRIMARY KEY REFERENCES users(id),category_id TEXT NOT NULL REFERENCES diet_categories(id));
CREATE TABLE IF NOT EXISTS diet_plans(id TEXT PRIMARY KEY,category_id TEXT NOT NULL REFERENCES diet_categories(id),category_name TEXT NOT NULL,week TEXT NOT NULL,title TEXT NOT NULL,items TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft',created_by TEXT NOT NULL REFERENCES users(id),published_at TEXT,UNIQUE(category_id,week));
CREATE TABLE IF NOT EXISTS diet_recipients(plan_id TEXT NOT NULL REFERENCES diet_plans(id),user_id TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,PRIMARY KEY(plan_id,user_id));
CREATE TABLE IF NOT EXISTS diet_reports(plan_id TEXT NOT NULL REFERENCES diet_plans(id),user_id TEXT NOT NULL REFERENCES users(id),date TEXT NOT NULL,entries TEXT NOT NULL,extras TEXT NOT NULL,submitted_at TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(plan_id,user_id,date));`);
const decode = p => p && ({...p,items:JSON.parse(p.items)});
function visiblePlan(user,d) {
 return decode(repo.one(`SELECT p.* FROM diet_plans p JOIN diet_recipients r ON r.plan_id=p.id WHERE r.user_id=? AND p.status='published' AND p.week<=? AND date(p.week,'+6 days')>=? ORDER BY p.published_at DESC LIMIT 1`,user.id,d,d));
}
async function workbookResponse(res, rows, filename) {
 const wb=new ExcelJS.Workbook(); const ws=wb.addWorksheet('Report');
 rows.forEach(r=>ws.addRow(r)); ws.getRow(1).font={bold:true,color:{argb:'FFFFFFFF'}};ws.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF126B59'}};
 ws.views=[{state:'frozen',ySplit:1}];ws.columns.forEach(c=>{c.width=24;c.alignment={vertical:'top',wrapText:true};});
 res.set({'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':`attachment; filename="${filename}.xlsx"`,'Cache-Control':'no-store'});
 res.send(Buffer.from(await wb.xlsx.writeBuffer()));
}
diet.use((req,res,next)=>{res.set('Cache-Control','no-store');next();});
diet.use('/care',care);
diet.get('/categories',admin,(req,res)=>{ensureBuiltInDietCategories();res.json(repo.all('SELECT c.*,COUNT(m.user_id) member_count FROM diet_categories c LEFT JOIN diet_members m ON m.category_id=c.id GROUP BY c.id ORDER BY c.name'));});
diet.post('/categories',admin,(req,res)=>{const {name}=z.object({name:z.string().trim().min(1).max(80)}).parse(req.body); const id=randomUUID();repo.run('INSERT INTO diet_categories VALUES (?,?)',id,name);res.status(201).json({id,name});});
diet.get('/members',admin,(req,res)=>{syncAllUnassignedDietMembers();res.json(repo.all("SELECT u.id,u.name,u.email,u.active,m.category_id FROM users u LEFT JOIN diet_members m ON m.user_id=u.id WHERE u.role='client' AND u.enrolled=1 ORDER BY u.name"));});
diet.put('/members/:id',admin,(req,res)=>{const {category_id}=z.object({category_id:z.string().nullable()}).parse(req.body);ensure(repo.one("SELECT id FROM users WHERE id=? AND role='client'",req.params.id),404,'Client not found');if(category_id){ensure(repo.one('SELECT id FROM diet_categories WHERE id=?',category_id),404,'Category not found');repo.run('INSERT INTO diet_members VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET category_id=excluded.category_id',req.params.id,category_id);}else repo.run('DELETE FROM diet_members WHERE user_id=?',req.params.id);res.json({ok:true});});
diet.post('/import',admin,async(req,res)=>{
 const {base64}=z.object({base64:z.string().min(1).max(5600000)}).parse(req.body);
 let wb=new ExcelJS.Workbook();try{const bytes=Buffer.from(base64,'base64');const archive=await unzipper.Open.buffer(bytes);if(archive.files.length>500||archive.files.reduce((n,f)=>n+f.uncompressedSize,0)>20*1024*1024)throw new Error('Workbook too large');await wb.xlsx.load(bytes);}catch{ensure(false,400,'Unable to read this file. Upload an .xlsx workbook.');}
 const candidates=[];
 for(const ws of wb.worksheets){ensure(ws.rowCount<=1000 && ws.columnCount<=100,400,'Workbook exceeds 1000 rows or 100 columns.');for(let n=1;n<=Math.min(ws.rowCount,30);n++){const row=ws.getRow(n);let dayCol=0;row.eachCell((c,k)=>{if(cellText(c).trim().toLowerCase()==='day')dayCol=k;});if(dayCol)candidates.push({ws,n,dayCol});}}
 ensure(candidates.length===1,400,'Use one diet sheet with a Day header and meal columns. Multiple diet sheets must be uploaded separately.');
 const {ws,n,dayCol}=candidates[0];const headers=ws.getRow(n);const items=[],seen=new Set();
 for(let r=n+1;r<=ws.rowCount;r++){
 const row=ws.getRow(r),label=cellText(row.getCell(dayCol)).trim();if(!label)continue;
 const day=days.findIndex(d=>d.toLowerCase()===label.toLowerCase()||d.slice(0,3).toLowerCase()===label.toLowerCase());ensure(day>=0,400,`Unrecognised day on row ${r}: ${label}`);ensure(!seen.has(day),400,`Duplicate ${label} row`);seen.add(day);
 row.eachCell((c,k)=>{if(k===dayCol||!cellText(c).trim())return;const meal=cellText(headers.getCell(k)).trim();ensure(meal,400,`Missing meal header in column ${k}`);ensure(!c.formula,400,'Replace formulas with plain text before importing.');const source=cellText(c).trim();ensure(source.length<=6000,400,'A meal cell is too long.');
 // Preserve the original cell; proposed splitting never invents units or amounts.
 const parts=/water/i.test(meal)?[source]:source.split(/\s*\+\s*/).filter(Boolean);
 parts.forEach(food=>items.push({id:randomUUID(),day,meal,food,planned:'',source}));});
 }
 ensure(items.length>0&&items.length<=500,400,'No valid diet items, or more than 500 items.');
 res.json({items,warnings:['Review each proposed food split and fill planned quantities where supplied. Blank means not specified; no calories are inferred.',...days.filter((d,i)=>!seen.has(i)).map(d=>`${d} is not present in this workbook.`)]});
});
diet.get('/plans',admin,(req,res)=>res.json(repo.all('SELECT p.*, (SELECT COUNT(*) FROM diet_recipients r WHERE r.plan_id=p.id) recipient_count FROM diet_plans p ORDER BY week DESC').map(decode)));
diet.post('/plans',admin,(req,res)=>{const p=planSchema.parse(req.body);const c=repo.one('SELECT * FROM diet_categories WHERE id=?',p.category_id);ensure(c,404,'Category not found');const old=repo.one('SELECT * FROM diet_plans WHERE category_id=? AND week=?',p.category_id,p.week);ensure(!old||old.status==='draft',409,'This category already has a published plan for that week. Published plans are locked to preserve reports.');const id=old?.id||randomUUID();repo.run(`INSERT INTO diet_plans(id,category_id,category_name,week,title,items,created_by) VALUES (?,?,?,?,?,?,?) ON CONFLICT(category_id,week) DO UPDATE SET title=excluded.title,items=excluded.items`,id,p.category_id,c.name,p.week,p.title,JSON.stringify(p.items),req.user.id);res.json({id});});
diet.post('/plans/:id/publish',admin,(req,res)=>{
 repo.transaction(()=>{const p=repo.one('SELECT * FROM diet_plans WHERE id=?',req.params.id);ensure(p,404,'Plan not found');ensure(p.status==='draft',409,'Already published');ensure(addDays(p.week,6)>=todayIST(),400,'Cannot publish an expired week');
 const recipients=repo.all("SELECT u.id,u.name FROM users u JOIN diet_members m ON m.user_id=u.id WHERE m.category_id=? AND u.active=1 AND u.enrolled=1",p.category_id);ensure(recipients.length,400,'Assign at least one active client before publishing');
 for(const u of recipients){ensure(!repo.one('SELECT r.user_id FROM diet_recipients r JOIN diet_plans p ON p.id=r.plan_id WHERE r.user_id=? AND p.week=?',u.id,p.week),409,`${u.name} already has a plan for this week`);repo.run('INSERT INTO diet_recipients VALUES (?,?,?)',p.id,u.id,u.name);}
 repo.run("UPDATE diet_plans SET status='published',published_at=? WHERE id=?",new Date().toISOString(),p.id);});res.json({ok:true});
});
diet.get('/today',(req,res)=>{ensure(req.user.role==='client',403,'Client access required');const d=date.parse(req.query.date||todayIST());const p=visiblePlan(req.user,d);const r=p&&repo.one('SELECT * FROM diet_reports WHERE plan_id=? AND user_id=? AND date=?',p.id,req.user.id,d);res.json({date:d,plan:p?{...p,items:p.items.filter(i=>i.day===weekday(d))}:null,report:r?{...r,entries:JSON.parse(r.entries),extras:JSON.parse(r.extras)}:null});});
const nutrient=z.number().nonnegative().max(100000).nullable().optional();
const imageStr=z.string().max(700000).refine(s=>!s||/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(s),'Upload a JPG, PNG or WebP image').optional();
const entry=z.object({id:z.string(),status:z.enum(['planned','changed','skipped']),quantity:z.number().positive().max(100000).nullable().default(null),unit:z.enum(['g','ml','piece','cup','tbsp','tsp','serving','liter']).default('g'),note:z.string().max(1000).default(''),replacement_food:z.string().max(300).optional(),calories:nutrient,protein:nutrient,carbs:nutrient,fat:nutrient,fiber:nutrient,image:imageStr}).refine(x=>x.status!=='changed'||x.quantity!==null,'Enter actual quantity');
const extra=z.object({food:text,quantity:z.number().positive().max(100000),unit:z.enum(['g','ml','piece','cup','tbsp','tsp','serving','liter']),calories:nutrient,protein:nutrient,carbs:nutrient,fat:nutrient,fiber:nutrient,note:z.string().max(1000).optional(),image:imageStr});
diet.put('/report',(req,res)=>{
 ensure(req.user.role==='client',403,'Client access required');const b=z.object({date,plan_id:z.string(),submit:z.boolean(),entries:z.array(entry).max(500),extras:z.array(extra).max(30)}).parse(req.body);ensure(b.date<=todayIST(),400,'Future reports cannot be saved');
 const p=visiblePlan(req.user,b.date);ensure(p&&p.id===b.plan_id,403,'No assigned plan for this date');const expected=p.items.filter(i=>i.day===weekday(b.date));ensure(expected.length,400,'No meals planned on this date');
 ensure(new Set(b.entries.map(e=>e.id)).size===b.entries.length&&b.entries.every(e=>expected.some(i=>i.id===e.id)),400,'Invalid or duplicate food entries');if(b.submit)ensure(b.entries.length===expected.length,400,'Choose a status for every food before submitting');
 const old=repo.one('SELECT * FROM diet_reports WHERE plan_id=? AND user_id=? AND date=?',p.id,req.user.id,b.date);ensure(!old?.submitted_at,409,'Report already submitted and locked');
 const now=new Date().toISOString();repo.run(`INSERT INTO diet_reports VALUES (?,?,?,?,?,?,?) ON CONFLICT(plan_id,user_id,date) DO UPDATE SET entries=excluded.entries,extras=excluded.extras,submitted_at=excluded.submitted_at,updated_at=excluded.updated_at`,p.id,req.user.id,b.date,JSON.stringify(b.entries),JSON.stringify(b.extras),b.submit?now:null,now);res.json({ok:true,submitted_at:b.submit?now:null});
});

const foodScanImage = z.string()
 .min(1)
 .max(5_500_000)
 .regex(/^data:image\/(jpeg|jpg|png|webp);base64,/i, 'Upload a JPG, PNG or WebP food image');
const foodNutritionSchema = {
 type: 'object',
 additionalProperties: false,
 properties: {
  isFood: { type: 'boolean' },
  foodName: { type: 'string' },
  portionGrams: { type: 'number' },
  calories: { type: 'number' },
  protein: { type: 'number' },
  carbs: { type: 'number' },
  fat: { type: 'number' },
  fiber: { type: 'number' },
  confidence: { type: 'number' },
  assumptions: { type: 'array', items: { type: 'string' } }
 },
 required: ['isFood','foodName','portionGrams','calories','protein','carbs','fat','fiber','confidence','assumptions']
};
diet.post('/food-scan', async (req,res,next) => {
 try {
  ensure(req.user.role === 'client', 403, 'Client access required');
  const { image } = z.object({ image: foodScanImage }).parse(req.body);
  const [header, encoded] = image.split(',', 2);
  const bytes = Buffer.from(encoded || '', 'base64');
  ensure(bytes.length > 0 && bytes.length <= 4 * 1024 * 1024, 400, 'Image must be 4 MB or smaller.');
  const mime = /^data:(image\/(?:jpeg|jpg|png|webp));base64,/i.exec(header + ',');
  ensure(mime, 400, 'Unsupported image format.');

  const safeNumber = (v) => Number.isFinite(Number(v)) ? Math.max(0, Math.min(100000, Number(v))) : 0;
  const formatResult = (nutrition, disclaimer) => ({
   foodName: String(nutrition.foodName || 'Identified food').slice(0, 300),
   portionGrams: safeNumber(nutrition.portionGrams),
   calories: safeNumber(nutrition.calories),
   protein: safeNumber(nutrition.protein),
   carbs: safeNumber(nutrition.carbs),
   fat: safeNumber(nutrition.fat),
   fiber: safeNumber(nutrition.fiber),
   confidence: Math.max(0, Math.min(1, safeNumber(nutrition.confidence))),
   assumptions: Array.isArray(nutrition.assumptions) ? nutrition.assumptions.slice(0, 8).map(x => String(x).slice(0, 400)) : [],
   disclaimer
  });

  let visionFailure = '';
  if (process.env.GEMINI_API_KEY) {
   const mimeType = mime[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : mime[1].toLowerCase();
   const models = [...new Set([process.env.GEMINI_VISION_MODEL, 'gemini-2.5-flash', 'gemini-2.0-flash'].filter(Boolean))];
   for (const model of models) {
    try {
     const gemRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(25000),
      body: JSON.stringify({
       contents: [{
        parts: [
         { text: 'Identify all visible foods (including South Indian & North Indian dishes such as idli, dosa, sambar, pongal, chapati, biryani, curries, juices) in this photo and estimate total portionGrams, calories (kcal), protein (g), carbs (g), fat (g), fiber (g). Reply ONLY with JSON matching: {"isFood":boolean,"foodName":string,"portionGrams":number,"calories":number,"protein":number,"carbs":number,"fat":number,"fiber":number,"confidence":number,"assumptions":string[]}' },
         { inline_data: { mime_type: mimeType, data: encoded } }
        ]
       }],
       generationConfig: {
        thinkingConfig: { thinkingBudget: 0 },
        responseMimeType: 'application/json',
        responseSchema: {
         type: 'OBJECT',
         properties: {
          isFood: { type: 'BOOLEAN' },
          foodName: { type: 'STRING' },
          portionGrams: { type: 'NUMBER' },
          calories: { type: 'NUMBER' },
          protein: { type: 'NUMBER' },
          carbs: { type: 'NUMBER' },
          fat: { type: 'NUMBER' },
          fiber: { type: 'NUMBER' },
          confidence: { type: 'NUMBER' },
          assumptions: { type: 'ARRAY', items: { type: 'STRING' } }
         },
         required: ['isFood','foodName','portionGrams','calories','protein','carbs','fat','fiber','confidence','assumptions']
        }
       }
      })
     });
     const gemJson = await gemRes.json().catch(() => ({}));
     const partsText = (gemJson?.candidates?.[0]?.content?.parts || [])
      .filter((p) => p?.text && !p?.thought)
      .map((p) => p.text)
      .join('\n')
      .replace(/^```(?:json)?\s*|\s*```$/gi, '')
      .trim();
     if (gemRes.ok && partsText) {
      let parsed = JSON.parse(partsText);
      if (Array.isArray(parsed)) {
       const items = parsed.filter(Boolean);
       parsed = items.length ? {
        isFood: true,
        foodName: items.map(x => x.foodName || x.food || x.name).filter(Boolean).join(', ') || 'Identified food',
        portionGrams: items.reduce((s, x) => s + safeNumber(x.portionGrams), 0),
        calories: items.reduce((s, x) => s + safeNumber(x.calories), 0),
        protein: items.reduce((s, x) => s + safeNumber(x.protein), 0),
        carbs: items.reduce((s, x) => s + safeNumber(x.carbs), 0),
        fat: items.reduce((s, x) => s + safeNumber(x.fat), 0),
        fiber: items.reduce((s, x) => s + safeNumber(x.fiber), 0),
        confidence: 0.85,
        assumptions: []
       } : { isFood: false };
      }
      ensure(parsed.isFood !== false, 422, 'No food was detected. Please upload a clear food photo.');
      res.set('Cache-Control', 'no-store');
      return res.json({
       success: true,
       data: formatResult(parsed, 'Gemini Vision AI estimate. Please review portion and nutrition before saving.')
      });
     }
     visionFailure = gemJson?.error?.message || `Gemini HTTP ${gemRes.status}`;
     console.error(`Gemini food scan (${model}) failed:`, visionFailure);
     if (gemRes.status === 400 || gemRes.status === 401 || gemRes.status === 403) break;
    } catch (gemErr) {
     if (gemErr?.status === 422) throw gemErr;
     visionFailure = gemErr?.message || 'Gemini request failed';
     console.error(`Gemini food scan (${model}) error:`, visionFailure);
    }
   }
  }

  let nutriNoFood = false;
  if (isNutriScanAvailable()) {
   try {
    const nutri = await scanFoodWithNutriScan(image);
    if (nutri?.isFood) {
     res.set('Cache-Control','no-store');
     return res.json({
      success: true,
      data: formatResult(nutri, 'NutriScan local estimate only. Portion size and nutrition may differ from the actual recipe. Please review before saving.')
     });
    }
    nutriNoFood = true;
   } catch (err) {
    console.error('NutriScan food scan failed:', err?.message || err);
   }
  }

  if (!process.env.OPENAI_API_KEY) {
   if (nutriNoFood) {
    return res.status(422).json({ error: 'No food was detected. Please upload a clear food photo.' });
   }
   const hint = !process.env.GEMINI_API_KEY
    ? 'AI food image scanner requires GEMINI_API_KEY on the backend server. Please configure GEMINI_API_KEY in Railway Variables (or use Lookup Nutrition / manual entry below).'
    : `AI food image scanner failed (${visionFailure || 'provider unavailable'}). Please try another photo or enter nutrition manually.`;
   return res.status(503).json({ error: hint });
  }

  const aiResponse = await fetch('https://api.openai.com/v1/responses', {
   method: 'POST',
   headers: {
    'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
    'Content-Type': 'application/json'
   },
   signal: AbortSignal.timeout(25000),
   body: JSON.stringify({
    model: process.env.OPENAI_VISION_MODEL || 'gpt-4.1-mini',
    store: false,
    instructions: [
     'You are a careful food identification and nutrition estimation assistant for the ChatHeal diet diary.',
     'Inspect the supplied food photograph. Identify each visible food where possible.',
     'Estimate the total edible portion shown in the image in grams and total nutrition for that pictured portion.',
     'Return total calories in kcal and protein, carbohydrates, fat and dietary fiber in grams.',
     'Do not pretend a photograph reveals exact weight, recipe, hidden oil, sugar, sauces or ingredients.',
     'Use conservative, realistic estimates and list important uncertainty in assumptions.',
     'If there is no food in the image, set isFood=false, foodName="Not food", and all numeric values to 0.',
     'If food is present but identification is uncertain, make a cautious best estimate and lower confidence.',
     'All numeric values must be non-negative. confidence must be between 0 and 1.',
     'Do not give medical advice.'
    ].join(' ')
    ,
    input: [{
     role: 'user',
     content: [
      { type: 'input_text', text: 'Identify the food and estimate portion grams, calories, protein, carbs, fat and fiber for the complete visible serving. Respond using the required JSON schema.' },
      { type: 'input_image', image_url: image, detail: 'high' }
     ]
    }],
    text: {
     format: {
      type: 'json_schema',
      name: 'chatheal_food_nutrition',
      strict: true,
      schema: foodNutritionSchema
     }
    },
    max_output_tokens: 900
   })
  });

  const aiData = await aiResponse.json().catch(() => ({}));
  if (!aiResponse.ok) {
   console.error('OpenAI food scan failed:', aiData?.error?.code || aiResponse.status);
   if (nutriNoFood) {
    return res.status(422).json({ error: 'No recognizable dish was detected by NutriScan. Please enter macros manually or try a clearer food photo.' });
   }
   return res.status(502).json({ error: 'AI food analysis is temporarily unavailable. Please try again.' });
  }
  const outputText = aiData.output_text || (aiData.output || [])
   .flatMap(item => item.content || [])
   .find(item => item.type === 'output_text')?.text;
  ensure(outputText, 502, 'AI did not return a readable nutrition estimate. Please try again.');
  let nutrition;
  try { nutrition = JSON.parse(outputText); }
  catch { ensure(false, 502, 'Could not read the AI nutrition estimate. Please try again.'); }
  ensure(nutrition.isFood, 422, 'No food was detected. Please upload a clear food photo.');
  res.set('Cache-Control','no-store');
  res.json({
   success: true,
   data: formatResult(nutrition, 'AI estimate only. Portion size and nutrition may differ from the actual recipe. Please review before saving.')
  });
 } catch (error) {
  next(error);
 }
});

diet.post('/food-lookup', async (req, res, next) => {
 try {
  ensure(req.user.role === 'client', 403, 'Client access required');
  const { query } = z.object({ query: z.string().trim().min(1).max(300) }).parse(req.body);
  const result = await lookupFoodWithNutriScan(query);
  if (!result?.isFood) {
   return res.status(404).json({ error: `No nutrition match found for "${query}". Try e.g. idli, sambar, masala dosa, chapati, butter chicken.` });
  }
  res.set('Cache-Control', 'no-store');
  res.json({
   success: true,
   data: {
    ...result,
    disclaimer: 'NutriScan South & North Indian database estimate. Please review before saving.'
   }
  });
 } catch (error) {
  next(error);
 }
});

function reports(d,cat){return repo.all(`SELECT p.id plan_id,p.category_id,p.category_name,p.title,p.items,r.user_id,r.name,x.entries,x.extras,x.submitted_at,x.updated_at FROM diet_plans p JOIN diet_recipients r ON r.plan_id=p.id LEFT JOIN diet_reports x ON x.plan_id=p.id AND x.user_id=r.user_id AND x.date=? WHERE p.status='published' AND p.week<=? AND date(p.week,'+6 days')>=? ${cat?'AND p.category_id=?':''} ORDER BY p.category_name,r.name`,d,d,d,...(cat?[cat]:[])).map(r=>({...r,date:d,items:JSON.parse(r.items).filter(i=>i.day===weekday(d)),entries:r.submitted_at?JSON.parse(r.entries):[],extras:r.submitted_at?JSON.parse(r.extras):[]}));}
function exportRows(rs){const rows=[['Date','User ID','Name','Category','Plan','Meal','Food','Planned quantity','Actual quantity','Unit','Status','Notes','Submitted at','Original plan cell','Replacement food','Calories (kcal)','Protein (g)','Carbs (g)','Fat (g)','Fiber (g)']];for(const r of rs){for(const i of r.items){const e=r.entries.find(e=>e.id===i.id);rows.push([r.date,r.user_id,r.name,r.category_name,r.title,i.meal,i.food,i.planned,e?.status==='changed'?e.quantity:e?.status==='skipped'?0:'',e?.status==='changed'?e.unit:'',e?.status||'Pending',e?.note||'',r.submitted_at||'',i.source,e?.replacement_food||'',e?.calories??'',e?.protein??'',e?.carbs??'',e?.fat??'',e?.fiber??'']);}for(const e of r.extras)rows.push([r.date,r.user_id,r.name,r.category_name,r.title,'Extra',e.food,'',e.quantity,e.unit,'Extra',e.note||'',r.submitted_at,'','',e.calories??'',e.protein??'',e.carbs??'',e.fat??'',e.fiber??'']);}return rows;}
diet.get('/reports',admin,(req,res)=>{const d=date.parse(req.query.date||todayIST());res.json(reports(d,req.query.category_id?String(req.query.category_id):''));});
diet.get('/reports.xlsx',admin,async(req,res)=>{const d=date.parse(req.query.date||todayIST());let rs=reports(d,req.query.category_id?String(req.query.category_id):'');if(req.query.user_id)rs=rs.filter(r=>r.user_id===req.query.user_id);await workbookResponse(res,exportRows(rs),'ChatHeal-daily-'+d);});
const FOOD_MACROS=[
 {k:/\begg\b|\beggs\b/i,perUnit:true,unitGrams:50,cal:155,pro:13,carb:1.1,fat:11,fib:0},
 {k:/chicken/i,cal:165,pro:31,carb:0,fat:3.6,fib:0},
 {k:/fish|salmon|rohu|tuna/i,cal:140,pro:22,carb:0,fat:5,fib:0},
 {k:/paneer/i,cal:265,pro:18,carb:3.6,fat:20,fib:0},
 {k:/curd|yogurt/i,cal:60,pro:3.5,carb:4.7,fat:3.3,fib:0},
 {k:/milk/i,cal:62,pro:3.2,carb:4.8,fat:3.3,fib:0},
 {k:/chia/i,cal:486,pro:17,carb:42,fat:31,fib:34},
 {k:/seed|flax|pumpkin seed|sunflower/i,cal:520,pro:20,carb:22,fat:42,fib:14},
 {k:/almond|badam|walnut|nut/i,cal:580,pro:21,carb:21,fat:50,fib:12},
 {k:/apple/i,cal:52,pro:0.3,carb:14,fat:0.2,fib:2.4},
 {k:/guava/i,cal:68,pro:2.6,carb:14,fat:1,fib:5.4},
 {k:/banana/i,cal:89,pro:1.1,carb:23,fat:0.3,fib:2.6},
 {k:/sweet potato/i,cal:86,pro:1.6,carb:20,fat:0.1,fib:3},
 {k:/payaru|moong|gram|lentil|dal|sundal|sprout|chickpea/i,cal:115,pro:8.5,carb:20,fat:0.6,fib:7.5},
 {k:/idly|idli/i,cal:146,pro:4.5,carb:30,fat:0.5,fib:1.2},
 {k:/dosai|dosa|pesarattu/i,perUnit:true,unitGrams:80,cal:165,pro:6,carb:28,fat:3.2,fib:2.8},
 {k:/chapati|roti|phulka/i,perUnit:true,unitGrams:40,cal:240,pro:8,carb:46,fat:2.5,fib:5},
 {k:/millet|rice|sambar|rasam|khichdi|poha|upma/i,cal:125,pro:3.2,carb:26,fat:1.2,fib:2.5},
 {k:/oats/i,cal:389,pro:17,carb:66,fat:7,fib:10.6},
 {k:/keerai|spinach|greens/i,cal:35,pro:3,carb:4.5,fat:0.8,fib:3.2},
 {k:/poriyal|vegetable|veg|carrot|carror|cucumber|tomato|onion|salad|beans|cabbage/i,cal:38,pro:1.5,carb:7.5,fat:0.5,fib:2.8},
 {k:/pumkin|pumpkin|ash gourd|juice|amla/i,cal:20,pro:0.6,carb:4.2,fat:0.1,fib:0.8},
 {k:/cumin|fenugreek|sombu|fennel|malli/i,cal:30,pro:1,carb:5,fat:0.5,fib:2},
];

function estimateEntryMacros(foodText, qty, unit, dbFoods) {
  const txt = String(foodText || '').toLowerCase();
  if (!txt || /water/.test(txt) && !/juice|amla/.test(txt)) {
    return { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 };
  }
  const matches = FOOD_MACROS.filter(m => m.k.test(txt));
  if (matches.length > 0) {
    // Extract explicit gram/piece numbers from text if qty is not provided
    let totalCal = 0, totalPro = 0, totalCarb = 0, totalFat = 0, totalFib = 0;
    for (const m of matches) {
      let grams = qty;
      if (!grams) {
        if (m.perUnit) {
          const unitMatch = txt.match(/(\d+(?:\.\d+)?)\s*(?:whole|piece|pcs|dosai|dosa|egg|roti|chapati)?/i);
          const count = unitMatch ? Number(unitMatch[1]) : 1;
          grams = (count > 0 && count <= 10 ? count : 1) * (m.unitGrams || 50);
        } else {
          const gMatch = txt.match(/(\d+(?:\.\d+)?)\s*(?:gm|g|ml)\b/i);
          const tbsMatch = txt.match(/(\d+(?:\.\d+)?)\s*(?:tbs|tbsp)\b/i);
          if (gMatch) grams = Number(gMatch[1]);
          else if (tbsMatch) grams = Number(tbsMatch[1]) * 14;
          else grams = /poriyal|keerai|salad|rice|millet/i.test(txt) ? 120 : 80;
        }
      } else if (unit === 'piece' && m.perUnit) {
        grams = qty * (m.unitGrams || 50);
      }
      const factor = (grams || 100) / 100;
      totalCal += m.cal * factor;
      totalPro += m.pro * factor;
      totalCarb += m.carb * factor;
      totalFat += m.fat * factor;
      totalFib += m.fib * factor;
    }
    return {
      calories: totalCal / (matches.length > 2 ? 1.4 : 1),
      protein: totalPro / (matches.length > 2 ? 1.4 : 1),
      carbs: totalCarb / (matches.length > 2 ? 1.4 : 1),
      fat: totalFat / (matches.length > 2 ? 1.4 : 1),
      fiber: totalFib / (matches.length > 2 ? 1.4 : 1),
    };
  }
  const dbMatch = dbFoods.find(f => txt.includes(f.name.toLowerCase()));
  if (dbMatch) {
    const factor = (qty || 100) / 100;
    return {
      calories: (Number(dbMatch.calories) || 0) * factor,
      protein: (Number(dbMatch.protein) || 0) * factor,
      carbs: (Number(dbMatch.carbs) || 0) * factor,
      fat: (Number(dbMatch.fat) || 0) * factor,
      fiber: 2.0 * factor,
    };
  }
  return { calories: 80, protein: 3, carbs: 14, fat: 1.5, fiber: 2 };
}

diet.get('/analytics',(req,res)=>{
  const targetId=req.user.role==='admin'?String(req.query.user_id||req.user.id):req.user.id;
  const d=date.parse(req.query.date||todayIST());
  const dayDates=Array.from({length:7},(_,idx)=>addDays(d,idx-6));
  const dietRows=repo.all(`SELECT r.plan_id,r.date,r.entries,r.extras,r.submitted_at,p.items plan_items FROM diet_reports r JOIN diet_plans p ON p.id=r.plan_id WHERE r.user_id=? AND r.date>=? AND r.date<=?`,targetId,dayDates[0],d);
  const logRows=repo.all(`SELECT l.date,l.grams,f.calories,f.protein,f.carbs,f.fat FROM food_logs l JOIN foods f ON f.id=l.food_id WHERE l.user_id=? AND l.date>=? AND l.date<=?`,targetId,dayDates[0],d);
  const dbFoods=repo.all('SELECT name,calories,protein,carbs,fat FROM foods');
  const daysData=dayDates.map(dayDate=>{
    let calories=0,protein=0,carbs=0,fat=0,fiber=0,hasReport=false,submitted=false;
    for(const r of dietRows.filter(x=>x.date===dayDate)){
      hasReport=true;
      if(r.submitted_at)submitted=true;
      const planItems=JSON.parse(r.plan_items||'[]');
      const entries=JSON.parse(r.entries||'[]');
      const extras=JSON.parse(r.extras||'[]');
      for(const e of entries){
        if(e.status==='skipped')continue;
        const hasManual=e.calories!=null||e.protein!=null||e.carbs!=null||e.fat!=null||e.fiber!=null;
        if(hasManual){
          calories+=Number(e.calories)||0;
          protein+=Number(e.protein)||0;
          carbs+=Number(e.carbs)||0;
          fat+=Number(e.fat)||0;
          fiber+=Number(e.fiber)||0;
        }else{
          const pItem=planItems.find(pi=>pi.id===e.id);
          const foodText=e.status==='changed'&&(e.replacement_food||e.note)?(e.replacement_food||e.note):`${pItem?.food||''} ${pItem?.planned||''}`;
          const est=e.status==='planned'?estimateMacros(foodText):estimateEntryMacros(foodText,e.quantity,e.unit,dbFoods);
          calories+=est.calories;
          protein+=est.protein;
          carbs+=est.carbs;
          fat+=est.fat;
          fiber+=est.fiber;
        }
      }
      for(const ex of extras){
        const hasManual=ex.calories!=null||ex.protein!=null||ex.carbs!=null||ex.fat!=null||ex.fiber!=null;
        if(hasManual){
          calories+=Number(ex.calories)||0;
          protein+=Number(ex.protein)||0;
          carbs+=Number(ex.carbs)||0;
          fat+=Number(ex.fat)||0;
          fiber+=Number(ex.fiber)||0;
        }else{
          const est=estimateEntryMacros(ex.food,ex.quantity,ex.unit,dbFoods);
          calories+=est.calories;
          protein+=est.protein;
          carbs+=est.carbs;
          fat+=est.fat;
          fiber+=est.fiber;
        }
      }
    }
    for(const l of logRows.filter(x=>x.date===dayDate)){
      const factor=(Number(l.grams)||0)/100;
      calories+=(Number(l.calories)||0)*factor;
      protein+=(Number(l.protein)||0)*factor;
      carbs+=(Number(l.carbs)||0)*factor;
      fat+=(Number(l.fat)||0)*factor;
    }
    return {
      date:dayDate,
      calories:Math.round(calories),
      protein:Math.round(protein),
      carbs:Math.round(carbs),
      fat:Math.round(fat),
      fiber:Math.round(fiber),
      hasReport,
      submitted,
    };
  });
  const totals=daysData.reduce((acc,cur)=>({
    calories:acc.calories+cur.calories,
    protein:acc.protein+cur.protein,
    carbs:acc.carbs+cur.carbs,
    fat:acc.fat+cur.fat,
    fiber:acc.fiber+cur.fiber,
  }),{calories:0,protein:0,carbs:0,fat:0,fiber:0});
  const activeDays=daysData.filter(x=>x.calories>0||x.protein>0||x.carbs>0||x.fat>0||x.fiber>0||x.hasReport).length||1;
  const averages={
    calories:Math.round(totals.calories/activeDays),
    protein:Math.round(totals.protein/activeDays),
    carbs:Math.round(totals.carbs/activeDays),
    fat:Math.round(totals.fat/activeDays),
    fiber:Math.round(totals.fiber/activeDays),
  };
  const targets=planTargetsForDate(targetId,d);
  res.json({date:d,targets,today:daysData[daysData.length-1],week:{days:daysData,totals,averages,activeDays}});
});
diet.get('/my-report.xlsx',async(req,res)=>{ensure(req.user.role==='client',403,'Client access required');const d=date.parse(req.query.date);const rs=reports(d,'').filter(r=>r.user_id===req.user.id&&r.submitted_at);ensure(rs.length,404,'No submitted report for this date');await workbookResponse(res,exportRows(rs),'My-food-report-'+d);});
