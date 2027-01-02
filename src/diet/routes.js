import { Router } from 'express';
import { care, planTargetsForDate, weekNumber } from './care.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import unzipper from 'unzipper';
import { COLLECTIONS, store } from '../repositories/portal.repository.js';
import { admin } from '../middleware/auth.js';
import { ensure } from '../shared/errors.js';
import { date } from '../shared/schemas.js';
import { scanFoodWithNutriScan, lookupFoodWithNutriScan, isNutriScanAvailable } from './nutriscan.js';
import { ensureBuiltInDietCategories, syncAllUnassignedDietMembers } from './categories.js';
import { createNotification } from '../services/portal.service.js';
import { formatChangedMealText, getIndbFoodById, resolveMealTextNutrition } from '../nutrition/nutritionEngine.js';

export const diet = Router();
export const days = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
export const todayIST = () => new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata'}).format(new Date());
const weekday = d => (new Date(d+'T00:00:00Z').getUTCDay()+6)%7;
const addDays = (d,n) => new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const cellText = c => c.value == null || (c.isMerged && c.master.value == null) ? '' : c.text;
const text = z.string().trim().min(1).max(2000);
const item = z.object({id:z.string().min(1).max(100),day:z.number().int().min(0).max(6),meal:text,food:text,planned:z.string().max(500),source:z.string().max(6000)});
const planSchema = z.object({
  id: z.string().min(1).max(100).optional(),
  category_id: text,
  week: date.refine(d => weekday(d) === 0, 'Choose a Monday'),
  program_week: z.number().int().min(1).max(104).nullable().optional(),
  target_user_ids: z.array(z.string().min(1).max(100)).max(200).optional(),
  title: z.string().trim().min(1).max(150),
  items: z.array(item).min(1).max(500),
  source_file_name: z.string().trim().max(200).optional(),
  source_file_base64: z.string().max(700000).optional(),
}).refine(p => new Set(p.items.map(i => i.id)).size === p.items.length, 'Duplicate item IDs');

const parseJson = (v, fb = []) => {
  if (!v) return fb;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fb; }
};
const decode = p => p && ({...p, items: parseJson(p.items, [])});

async function visiblePlan(user, d) {
  const [recipients, allPlans] = await Promise.all([
    store.whereEq(COLLECTIONS.DIET_RECIPIENTS, 'user_id', user.id),
    store.list(COLLECTIONS.DIET_PLANS),
  ]);
  const recPlanIds = new Set(recipients.map(r => r.plan_id));
  const matches = allPlans
    .filter(p => recPlanIds.has(p.id) && p.status === 'published' && p.week <= d && addDays(p.week, 6) >= d)
    .sort((a, b) => String(b.published_at || '').localeCompare(String(a.published_at || '')));
  return decode(matches[0] || null);
}

function calcRowHeight(values, colWidths, hiddenCols = new Set()) {
  let maxLines = 1;
  values.forEach((val, idx) => {
    if (hiddenCols.has(idx + 1)) return;
    const text = String(val ?? '').trim();
    if (!text) return;
    const width = Math.max(8, (colWidths[idx] || 14) - 3);
    const lines = text
      .split(/\r?\n/)
      .reduce((sum, part) => sum + Math.max(1, Math.ceil(part.length / width)), 0);
    if (lines > maxLines) maxLines = lines;
  });
  return Math.max(28, maxLines * 17 + 12);
}

async function workbookResponse(res, rows, filename) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Daily Report');
  rows.forEach(r => ws.addRow(r));

  const colWidths = [15, 10, 20, 32, 38, 18, 48, 20, 19, 12, 15, 30, 22, 26, 26, 16, 13, 12, 11, 11];
  const centerCols = new Set([1, 8, 9, 10, 11, 13, 16, 17, 18, 19, 20]);
  ws.columns.forEach((c, idx) => {
    c.width = colWidths[idx] || 14;
    c.alignment = {
      vertical: 'middle',
      horizontal: centerCols.has(idx + 1) ? 'center' : 'left',
      wrapText: true,
    };
  });
  // Hide raw technical User ID column for a cleaner sheet
  ws.getColumn(2).hidden = true;

  const headerRow = ws.getRow(1);
  headerRow.height = 34;
  headerRow.font = { name: 'Calibri', bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0D7261' } };
  headerRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    cell.alignment = {
      vertical: 'middle',
      horizontal: centerCols.has(colNumber) ? 'center' : 'left',
      wrapText: true,
    };
  });

  const statusColors = {
    Pending: { fill: 'FFFEF3C7', font: 'FF92400E' },
    planned: { fill: 'FFDCFCE7', font: 'FF166534' },
    changed: { fill: 'FFDBEAFE', font: 'FF1E40AF' },
    skipped: { fill: 'FFFEE2E2', font: 'FF991B1B' },
    Extra: { fill: 'FFF3E8FF', font: 'FF6B21A8' },
  };
  const makeBorder = (isGroupStart) => ({
    top: { style: isGroupStart ? 'medium' : 'thin', color: { argb: isGroupStart ? 'FFCBD5E1' : 'FFE2E8F0' } },
    left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
  });

  const hiddenMainCols = new Set([2]);
  let prevGroupKey = '';
  for (let rIdx = 2; rIdx <= ws.rowCount; rIdx++) {
    const row = ws.getRow(rIdx);
    const rawRow = rows[rIdx - 1] || [];
    const groupKey = `${rawRow[0] || ''}|${rawRow[1] || ''}|${rawRow[5] || ''}`;
    const isGroupStart = rIdx > 2 && groupKey !== prevGroupKey;
    prevGroupKey = groupKey;

    row.height = calcRowHeight(rawRow, colWidths, hiddenMainCols);
    const zebra = rIdx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC';
    const border = makeBorder(isGroupStart);
    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      cell.border = border;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebra } };
      cell.font = { name: 'Calibri', size: 10.5, color: { argb: 'FF1E293B' } };
      cell.alignment = {
        vertical: 'middle',
        horizontal: centerCols.has(colNumber) ? 'center' : 'left',
        wrapText: true,
      };
      if (colNumber === 6) {
        cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: 'FF0F4C3A' } };
      }
      if (colNumber === 11) {
        const badge = statusColors[String(cell.value || '')];
        if (badge) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: badge.fill } };
          cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: badge.font } };
          cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        }
      }
    });
  }

  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: Math.max(1, rows[0]?.length || 12) } };
  ws.views = [{ state: 'frozen', ySplit: 1 }];

  // Second clean sheet: Simple Summary without technical columns
  const simple = wb.addWorksheet('Simple Summary');
  const simpleRows = [['Date', 'Client', 'Category', 'Meal', 'Food', 'Quantity', 'Status', 'Notes', 'Calories (kcal)']];
  simple.addRow(simpleRows[0]);
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const qty = r[8] !== '' && r[8] != null ? `${r[8]} ${r[9] || ''}`.trim() : (r[7] || '-');
    const sr = [r[0], r[2], r[3], r[5], r[6], qty, r[10], r[11] || '', r[15] ?? ''];
    simpleRows.push(sr);
    simple.addRow(sr);
  }
  const simpleWidths = [15, 20, 32, 18, 48, 20, 15, 30, 16];
  const simpleCenterCols = new Set([1, 6, 7, 9]);
  simple.columns.forEach((c, idx) => {
    c.width = simpleWidths[idx] || 16;
    c.alignment = {
      vertical: 'middle',
      horizontal: simpleCenterCols.has(idx + 1) ? 'center' : 'left',
      wrapText: true,
    };
  });
  const sHead = simple.getRow(1);
  sHead.height = 34;
  sHead.font = { name: 'Calibri', bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
  sHead.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0D7261' } };
  sHead.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    cell.alignment = {
      vertical: 'middle',
      horizontal: simpleCenterCols.has(colNumber) ? 'center' : 'left',
      wrapText: true,
    };
  });
  let prevSimpleGroup = '';
  for (let rIdx = 2; rIdx <= simple.rowCount; rIdx++) {
    const row = simple.getRow(rIdx);
    const rawRow = simpleRows[rIdx - 1] || [];
    const groupKey = `${rawRow[0] || ''}|${rawRow[1] || ''}|${rawRow[3] || ''}`;
    const isGroupStart = rIdx > 2 && groupKey !== prevSimpleGroup;
    prevSimpleGroup = groupKey;

    row.height = calcRowHeight(rawRow, simpleWidths);
    const zebra = rIdx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC';
    const border = makeBorder(isGroupStart);
    row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      cell.border = border;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebra } };
      cell.font = { name: 'Calibri', size: 10.5, color: { argb: 'FF1E293B' } };
      cell.alignment = {
        vertical: 'middle',
        horizontal: simpleCenterCols.has(colNumber) ? 'center' : 'left',
        wrapText: true,
      };
      if (colNumber === 4) {
        cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: 'FF0F4C3A' } };
      }
      if (colNumber === 7) {
        const badge = statusColors[String(cell.value || '')];
        if (badge) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: badge.fill } };
          cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: badge.font } };
          cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        }
      }
    });
  }
  simple.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 9 } };
  simple.views = [{ state: 'frozen', ySplit: 1 }];

  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${filename}.xlsx"`,
    'Cache-Control': 'no-store',
  });
  res.send(Buffer.from(await wb.xlsx.writeBuffer()));
}

diet.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
diet.use('/care', care);

diet.get('/categories', admin, async (req, res, next) => {
  try {
    await ensureBuiltInDietCategories();
    const [cats, members] = await Promise.all([
      store.list(COLLECTIONS.DIET_CATEGORIES),
      store.list(COLLECTIONS.DIET_MEMBERS),
    ]);
    const counts = new Map();
    for (const m of members) {
      counts.set(m.category_id, (counts.get(m.category_id) || 0) + 1);
    }
    res.json(
      cats
        .map(c => ({ ...c, member_count: counts.get(c.id) || 0 }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name))),
    );
  } catch (err) { next(err); }
});

diet.post('/categories', admin, async (req, res, next) => {
  try {
    const { name } = z.object({ name: z.string().trim().min(1).max(80) }).parse(req.body);
    const id = randomUUID();
    await store.set(COLLECTIONS.DIET_CATEGORIES, id, { id, name });
    res.status(201).json({ id, name });
  } catch (err) { next(err); }
});

diet.get('/members', admin, async (req, res, next) => {
  try {
    await syncAllUnassignedDietMembers();
    const today = todayIST();
    const [users, members, careProfiles, healthAssessments, pubAssessments, allRecipients, allPlans] = await Promise.all([
      store.list(COLLECTIONS.USERS),
      store.list(COLLECTIONS.DIET_MEMBERS),
      store.list(COLLECTIONS.CARE_PROFILES),
      store.list(COLLECTIONS.HEALTH_ASSESSMENTS),
      store.list(COLLECTIONS.PUBLIC_ASSESSMENTS),
      store.list(COLLECTIONS.DIET_RECIPIENTS),
      store.list(COLLECTIONS.DIET_PLANS),
    ]);
    const memMap = new Map(members.map(m => [m.user_id, m.category_id]));
    const profileMap = new Map(careProfiles.map(cp => [cp.user_id, cp]));
    const healthMap = new Map(healthAssessments.map(ha => [ha.id, ha]));
    const planMap = new Map(allPlans.map(p => [p.id, p]));

    res.json(
      users
        .filter(u => u.role === 'client' && Number(u.enrolled ?? 1) === 1)
        .map(u => {
          const cp = profileMap.get(u.id);
          const cpData = parseJson(cp?.data, {});
          const haData = parseJson(healthMap.get(u.id)?.data, {});
          const emailLower = String(u.email || '').trim().toLowerCase();
          const pub = pubAssessments
            .filter(pa => pa.linked_user_id === u.id || String(pa.email || '').trim().toLowerCase() === emailLower)
            .sort((a, b) => String(b.paid_at || b.created_at || '').localeCompare(String(a.paid_at || a.created_at || '')))[0];
          let joined = cpData?.joined || null;
          if (!joined) {
            const rawDate = pub?.paid_at || pub?.created_at || '';
            if (rawDate && /^\d{4}-\d{2}-\d{2}/.test(rawDate)) {
              joined = rawDate.slice(0, 10);
            }
          }
          const currentWeek = joined ? (weekNumber(joined, today) || 1) : 1;
          const pubData = parseJson(pub?.data, {});
          const gender = String(u.gender || haData?.gender || pubData?.gender || pub?.gender || '');
          const avatar = String(u.avatar || '');
          const assignedPlans = allRecipients
            .filter(r => r.user_id === u.id)
            .map(r => planMap.get(r.plan_id))
            .filter(p => p && p.status === 'published')
            .map(p => ({
              plan_id: p.id,
              week: p.week,
              program_week: p.program_week || null,
              title: p.title,
            }));

          return {
            id: u.id,
            name: u.name,
            email: u.email,
            active: u.active,
            avatar,
            gender,
            category_id: memMap.get(u.id) || null,
            joined,
            current_week: currentWeek,
            assigned_plans: assignedPlans,
          };
        })
        .sort((a, b) => String(a.name).localeCompare(String(b.name))),
    );
  } catch (err) { next(err); }
});

diet.put('/members/:id', admin, async (req, res, next) => {
  try {
    const { category_id } = z.object({ category_id: z.string().nullable() }).parse(req.body);
    const u = await store.get(COLLECTIONS.USERS, req.params.id);
    ensure(u && u.role === 'client', 404, 'Client not found');
    if (category_id) {
      ensure(await store.get(COLLECTIONS.DIET_CATEGORIES, category_id), 404, 'Category not found');
      await store.set(COLLECTIONS.DIET_MEMBERS, req.params.id, {
        user_id: req.params.id,
        category_id,
      });
    } else {
      await store.remove(COLLECTIONS.DIET_MEMBERS, req.params.id);
    }
    res.json({ ok: true });
  } catch (err) { next(err); }
});

diet.post('/import', admin, async (req, res) => {
  const { base64 } = z.object({ base64: z.string().min(1).max(5600000) }).parse(req.body);
  let wb = new ExcelJS.Workbook();
  try {
    const bytes = Buffer.from(base64, 'base64');
    const archive = await unzipper.Open.buffer(bytes);
    if (archive.files.length > 500 || archive.files.reduce((n, f) => n + f.uncompressedSize, 0) > 20 * 1024 * 1024) throw new Error('Workbook too large');
    await wb.xlsx.load(bytes);
  } catch {
    ensure(false, 400, 'Unable to read this file. Upload an .xlsx workbook.');
  }
  const candidates = [];
  for (const ws of wb.worksheets) {
    ensure(ws.rowCount <= 1000 && ws.columnCount <= 100, 400, 'Workbook exceeds 1000 rows or 100 columns.');
    for (let n = 1; n <= Math.min(ws.rowCount, 30); n++) {
      const row = ws.getRow(n);
      let dayCol = 0;
      row.eachCell((c, k) => { if (cellText(c).trim().toLowerCase() === 'day') dayCol = k; });
      if (dayCol) candidates.push({ ws, n, dayCol });
    }
  }
  ensure(candidates.length === 1, 400, 'Use one diet sheet with a Day header and meal columns. Multiple diet sheets must be uploaded separately.');
  const { ws, n, dayCol } = candidates[0];
  const headers = ws.getRow(n);
  const items = [], seen = new Set();
  for (let r = n + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r), label = cellText(row.getCell(dayCol)).trim();
    if (!label) continue;
    const day = days.findIndex(d => d.toLowerCase() === label.toLowerCase() || d.slice(0, 3).toLowerCase() === label.toLowerCase());
    ensure(day >= 0, 400, `Unrecognised day on row ${r}: ${label}`);
    ensure(!seen.has(day), 400, `Duplicate ${label} row`);
    seen.add(day);
    row.eachCell((c, k) => {
      if (k === dayCol || !cellText(c).trim()) return;
      const meal = cellText(headers.getCell(k)).trim();
      ensure(meal, 400, `Missing meal header in column ${k}`);
      ensure(!c.formula, 400, 'Replace formulas with plain text before importing.');
      const source = cellText(c).trim();
      ensure(source.length <= 6000, 400, 'A meal cell is too long.');
      // Preserve the original cell; proposed splitting never invents units or amounts.
      const parts = /water/i.test(meal) ? [source] : source.split(/\s*\+\s*/).filter(Boolean);
      parts.forEach(food => items.push({ id: randomUUID(), day, meal, food, planned: '', source }));
    });
  }
  ensure(items.length > 0 && items.length <= 500, 400, 'No valid diet items, or more than 500 items.');
  res.json({
    items,
    warnings: [
      'Review each proposed food split and fill planned quantities where supplied. Blank means not specified; no calories are inferred.',
      ...days.filter((d, i) => !seen.has(i)).map(d => `${d} is not present in this workbook.`),
    ],
  });
});

diet.get('/plans', admin, async (req, res, next) => {
  try {
    const [plans, recipients] = await Promise.all([
      store.list(COLLECTIONS.DIET_PLANS),
      store.list(COLLECTIONS.DIET_RECIPIENTS),
    ]);
    const recByPlan = new Map();
    for (const r of recipients) {
      const list = recByPlan.get(r.plan_id) || [];
      list.push(r.name);
      recByPlan.set(r.plan_id, list);
    }
    res.json(
      plans
        .map(p => {
          const names = recByPlan.get(p.id) || [];
          const { source_file_base64: _b64, ...rest } = decode(p);
          return {
            ...rest,
            recipient_count: names.length,
            recipient_names: names,
            program_week: p.program_week || null,
            target_user_ids: Array.isArray(p.target_user_ids) ? p.target_user_ids : [],
            source_file_name: p.source_file_name || '',
            has_source_file: Boolean(_b64),
          };
        })
        .sort((a, b) => String(b.week).localeCompare(String(a.week))),
    );
  } catch (err) { next(err); }
});

diet.post('/plans', admin, async (req, res, next) => {
  try {
    const p = planSchema.parse(req.body);
    const c = await store.get(COLLECTIONS.DIET_CATEGORIES, p.category_id);
    ensure(c, 404, 'Category not found');

    const targetIds = Array.isArray(p.target_user_ids)
      ? [...new Set(p.target_user_ids.filter(Boolean))]
      : [];
    const clientScoped = Boolean(targetIds.length || p.program_week != null);

    let old = p.id ? await store.get(COLLECTIONS.DIET_PLANS, p.id) : null;
    if (!old && !clientScoped) {
      old = await store.findOne(
        COLLECTIONS.DIET_PLANS,
        pl =>
          pl.category_id === p.category_id &&
          pl.week === p.week &&
          !pl.client_scoped,
      );
    }
    ensure(!old || old.status === 'draft', 409, 'This category already has a published plan for that week. Published plans are locked to preserve reports.');
    const id = old?.id || randomUUID();
    await store.set(COLLECTIONS.DIET_PLANS, id, {
      id,
      category_id: p.category_id,
      category_name: c.name,
      week: p.week,
      program_week: p.program_week ?? null,
      client_scoped: clientScoped,
      target_user_ids: targetIds,
      title: p.title,
      items: p.items,
      status: old?.status || 'draft',
      created_by: old?.created_by || req.user.id,
      published_at: old?.published_at || null,
      source_file_name: p.source_file_name || old?.source_file_name || '',
      source_file_base64: p.source_file_base64 || old?.source_file_base64 || '',
    });
    res.json({ id });
  } catch (err) { next(err); }
});

diet.post('/plans/:id/publish', admin, async (req, res, next) => {
  try {
    const p = await store.get(COLLECTIONS.DIET_PLANS, req.params.id);
    ensure(p, 404, 'Plan not found');
    ensure(p.status === 'draft', 409, 'Already published');
    ensure(addDays(p.week, 6) >= todayIST(), 400, 'Cannot publish an expired week');

    const bodyTargets = Array.isArray(req.body?.target_user_ids)
      ? [...new Set(req.body.target_user_ids.map(String).filter(Boolean))]
      : null;
    const explicitTargetIds = bodyTargets && bodyTargets.length
      ? bodyTargets
      : Array.isArray(p.target_user_ids) && p.target_user_ids.length
        ? p.target_user_ids
        : null;

    const [users, members, allRecipients, allPlans] = await Promise.all([
      store.list(COLLECTIONS.USERS),
      store.list(COLLECTIONS.DIET_MEMBERS),
      store.list(COLLECTIONS.DIET_RECIPIENTS),
      store.list(COLLECTIONS.DIET_PLANS),
    ]);

    let recipients;
    if (explicitTargetIds) {
      const targetSet = new Set(explicitTargetIds);
      recipients = users.filter(
        u => targetSet.has(u.id) && u.role === 'client' && Number(u.active) === 1 && Number(u.enrolled ?? 1) === 1,
      );
      ensure(recipients.length, 400, 'Select at least one active client before publishing');
    } else {
      const catUserIds = new Set(members.filter(m => m.category_id === p.category_id).map(m => m.user_id));
      recipients = users.filter(
        u => catUserIds.has(u.id) && Number(u.active) === 1 && Number(u.enrolled ?? 1) === 1,
      );
      ensure(recipients.length, 400, 'Assign at least one active client before publishing');
    }

    const planMap = new Map(allPlans.map(pl => [pl.id, pl]));
    for (const u of recipients) {
      const conflict = allRecipients.find(
        r => r.user_id === u.id && planMap.get(r.plan_id)?.week === p.week,
      );
      ensure(!conflict, 409, `${u.name} already has a plan for this week`);
    }

    for (const u of recipients) {
      const recId = `${p.id}_${u.id}`;
      await store.set(COLLECTIONS.DIET_RECIPIENTS, recId, {
        id: recId,
        plan_id: p.id,
        user_id: u.id,
        name: u.name,
      });
    }
    await store.update(COLLECTIONS.DIET_PLANS, p.id, {
      status: 'published',
      published_at: new Date().toISOString(),
      target_user_ids: recipients.map(u => u.id),
    });
    for (const u of recipients) {
      try {
        await createNotification({
          scope: 'client',
          target_user_id: u.id,
          target_email: u.email,
          type: 'diet_plan',
          title: `New Diet Plan: ${p.title}`,
          message: `Your coach published ${p.title} (${p.week}). Open Diet Plan to view today's meals.`,
          created_by: req.user.id,
        });
      } catch {}
    }
    res.json({ ok: true, recipient_count: recipients.length });
  } catch (err) { next(err); }
});

const updatePlanSchema = z.object({
  title: z.string().trim().min(1).max(150),
  items: z.array(item).min(1).max(500),
  source_file_name: z.string().trim().max(200).optional(),
  source_file_base64: z.string().max(700000).optional(),
}).refine(p => new Set(p.items.map(i => i.id)).size === p.items.length, 'Duplicate item IDs');

diet.put('/plans/:id', admin, async (req, res, next) => {
  try {
    const p = await store.get(COLLECTIONS.DIET_PLANS, req.params.id);
    ensure(p, 404, 'Plan not found');
    const body = updatePlanSchema.parse(req.body);
    await store.update(COLLECTIONS.DIET_PLANS, p.id, {
      title: body.title,
      items: body.items,
      source_file_name: body.source_file_name || p.source_file_name || '',
      source_file_base64: body.source_file_base64 || p.source_file_base64 || '',
      updated_at: new Date().toISOString(),
    });
    res.json({ ok: true, id: p.id });
  } catch (err) { next(err); }
});

async function canReadPlan(user, plan) {
  if (!user || !plan) return false;
  if (user.role === 'admin') return true;
  if (plan.status !== 'published') return false;
  if (Array.isArray(plan.target_user_ids) && plan.target_user_ids.includes(user.id)) {
    return true;
  }
  const recs = await store.whereEq(COLLECTIONS.DIET_RECIPIENTS, 'user_id', user.id);
  return recs.some(r => r.plan_id === plan.id);
}

async function buildPrintableWeeklyPlanWorkbook(p, items, opts = {}) {
  const clientName = String(opts.clientName || '').trim();
  const weekNum = opts.weekNumber ?? p.program_week ?? null;
  const wb = new ExcelJS.Workbook();
  const baseTab = clientName
    ? `${clientName.slice(0, 18)} W${weekNum || 1}`
    : (p.title ? String(p.title) : 'Weekly Diet Chart');
  const ws = wb.addWorksheet(baseTab.replace(/[\\/?*\[\]:]/g, '').slice(0, 28) || 'Weekly Diet Chart', {
    pageSetup: {
      paperSize: 9,
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 1,
      margins: { left: 0.35, right: 0.35, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 },
    },
  });

  const activeDayIndexes = [];
  for (let dIdx = 0; dIdx < 7; dIdx++) {
    if (items.some((i) => i.day === dIdx)) activeDayIndexes.push(dIdx);
  }
  const dayIndexes = activeDayIndexes.length ? activeDayIndexes : [0, 1, 2, 3, 4, 5, 6];
  const meals = [...new Set(items.map((i) => i.meal).filter(Boolean))];
  const totalCols = 1 + dayIndexes.length;

  const fmtShort = (dIdx) => {
    if (!p.week) return days[dIdx];
    const iso = addDays(p.week, dIdx);
    const dt = new Date(iso + 'T00:00:00Z');
    const dd = dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', timeZone: 'UTC' });
    return `${days[dIdx]}\n(${dd})`;
  };

  const thinBorder = {
    top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
  };
  const mealBottomBorder = {
    top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    bottom: { style: 'medium', color: { argb: 'FF99D5C4' } },
    left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
  };

  // Title banner
  ws.addRow([
    clientName
      ? `ChatHeal · ${clientName} · Week ${weekNum || 1} Diet & Habit Checklist`
      : 'ChatHeal · Weekly Diet & Habit Checklist Chart',
  ]);
  ws.mergeCells(1, 1, 1, totalCols);
  const r1 = ws.getRow(1);
  r1.height = 28;
  r1.getCell(1).font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FFFFFFFF' } };
  r1.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F4C3A' } };
  r1.getCell(1).alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

  // Subtitle banner (avoid duplicating Week X or category name if already inside title)
  const rawTitle = String(p.title || 'Weekly Diet Plan').trim();
  const parts = [];
  if (weekNum && !new RegExp(`\\bweek\\s*${weekNum}\\b`, 'i').test(rawTitle)) {
    parts.push(`Week ${weekNum}`);
  }
  parts.push(rawTitle);
  if (p.category_name && !rawTitle.toLowerCase().includes(String(p.category_name).toLowerCase())) {
    parts.push(p.category_name);
  }
  if (p.week) {
    parts.push(`${p.week} to ${addDays(p.week, 6)}`);
  }
  ws.addRow([parts.join(' · ')]);
  ws.mergeCells(2, 1, 2, totalCols);
  const r2 = ws.getRow(2);
  r2.height = 22;
  r2.getCell(1).font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF0F4C3A' } };
  r2.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F6F1' } };
  r2.getCell(1).alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

  // How-to-use instruction banner
  ws.addRow(['How to use: Print & stick this chart on your wall/fridge — tick ☐ Done as you finish each meal every day!']);
  ws.mergeCells(3, 1, 3, totalCols);
  const r3 = ws.getRow(3);
  r3.height = 20;
  r3.getCell(1).font = { name: 'Calibri', size: 9.5, italic: true, color: { argb: 'FF475569' } };
  r3.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
  r3.getCell(1).alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

  // Table header: Days across the top
  const headerRow = ws.addRow(['Meal / Routine', ...dayIndexes.map(fmtShort)]);
  headerRow.height = 34;
  headerRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0D7261' } };
    cell.alignment = {
      vertical: 'middle',
      horizontal: colNumber === 1 ? 'left' : 'center',
      wrapText: true,
    };
    cell.border = thinBorder;
  });

  // Meal slots going down (each meal = Food Plan row + Checkoff row)
  const colWidths = [22, ...dayIndexes.map(() => 25)];
  for (const meal of meals) {
    const foodVals = [
      String(meal).toUpperCase(),
      ...dayIndexes.map((dIdx) => {
        const list = items
          .filter((i) => i.day === dIdx && i.meal === meal)
          .map((i) => (i.planned ? `${i.food} (${i.planned})` : i.food));
        if (!list.length) return '—';
        return list.length > 1 ? list.map((x) => `• ${x}`).join('\n') : list[0];
      }),
    ];
    const foodRow = ws.addRow(foodVals);
    foodRow.height = calcRowHeight(foodVals, colWidths);
    foodRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      cell.border = thinBorder;
      if (colNumber === 1) {
        cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF0F4C3A' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0FDF9' } };
        cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
      } else {
        cell.font = { name: 'Calibri', size: 10, color: { argb: 'FF1E293B' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } };
        cell.alignment = { vertical: 'top', horizontal: 'left', wrapText: true };
      }
    });

    const tickVals = [
      '  ✓ Completed?',
      ...dayIndexes.map((dIdx) => {
        const hasFood = items.some((i) => i.day === dIdx && i.meal === meal);
        return hasFood ? '☐ Done' : '—';
      }),
    ];
    const tickRow = ws.addRow(tickVals);
    tickRow.height = 22;
    tickRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      cell.border = mealBottomBorder;
      if (colNumber === 1) {
        cell.font = { name: 'Calibri', size: 9.5, italic: true, color: { argb: 'FF475569' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
        cell.alignment = { vertical: 'middle', horizontal: 'left' };
      } else {
        cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF0D7261' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF7FBF9' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
        if (cell.value === '☐ Done') {
          cell.dataValidation = {
            type: 'list',
            allowBlank: true,
            formulae: ['"☐ Done,✔ Taken,✕ Skipped"'],
          };
        }
      }
    });
  }

  // Bottom overall daily checklist row
  const summaryRow = ws.addRow([
    'DAILY CHECKLIST',
    ...dayIndexes.map(() => '☐ All Meals Done!'),
  ]);
  summaryRow.height = 26;
  summaryRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    cell.border = thinBorder;
    if (colNumber === 1) {
      cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F4C3A' } };
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
    } else {
      cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF0F4C3A' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F6F1' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.dataValidation = {
        type: 'list',
        allowBlank: true,
        formulae: ['"☐ All Meals Done!,✔ Day Complete"'],
      };
    }
  });

  ws.columns.forEach((c, idx) => {
    c.width = colWidths[idx] || 25;
  });
  ws.views = [{ state: 'frozen', xSplit: 1, ySplit: 4 }];

  return Buffer.from(await wb.xlsx.writeBuffer());
}

diet.get('/plans/:id/source.xlsx', async (req, res, next) => {
  try {
    const p = await store.get(COLLECTIONS.DIET_PLANS, req.params.id);
    ensure(await canReadPlan(req.user, p), 404, 'Plan not found');

    const targetUserId =
      req.user.role === 'admin'
        ? String(req.query.user_id || '').trim()
        : req.user.id;
    const targetUser =
      targetUserId === req.user.id
        ? req.user
        : targetUserId
          ? await store.get(COLLECTIONS.USERS, targetUserId)
          : null;

    let computedWeek = p.program_week ? Number(p.program_week) : null;
    if (!computedWeek && targetUser?.id) {
      const cp = await store.get(COLLECTIONS.CARE_PROFILES, targetUser.id);
      const joined = parseJson(cp?.data, {})?.joined || null;
      if (joined && p.week && p.week >= joined) {
        computedWeek = Math.floor((Date.parse(p.week) - Date.parse(joined)) / 604800000) + 1;
      }
    }
    const queryWeek = Number(req.query.week);
    if (Number.isInteger(queryWeek) && queryWeek > 0 && queryWeek <= 104) {
      computedWeek = queryWeek;
    }
    const weekNumber = computedWeek || 1;
    const clientName = String(targetUser?.name || '').trim();

    let rawName;
    if (clientName) {
      rawName = `${clientName}_W${weekNumber}.xlsx`;
    } else {
      rawName = p.source_file_name || `${p.title || 'diet-plan'}.xlsx`;
    }
    const safeAsciiName = rawName.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
    const fileName = (safeAsciiName.toLowerCase().endsWith('.xlsx') ? safeAsciiName : `${safeAsciiName}.xlsx`).replace(/(\.xlsx)+$/i, '.xlsx');

    const items = parseJson(p.items, []);
    let buf;
    if (items.length > 0) {
      buf = await buildPrintableWeeklyPlanWorkbook(p, items, { clientName, weekNumber });
    } else if (p.source_file_base64) {
      buf = Buffer.from(p.source_file_base64, 'base64');
    } else {
      buf = await buildPrintableWeeklyPlanWorkbook(p, [], { clientName, weekNumber });
    }

    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store',
    });
    res.send(buf);
  } catch (err) { next(err); }
});

diet.get('/plans/:id/source-preview', async (req, res, next) => {
  try {
    const p = await store.get(COLLECTIONS.DIET_PLANS, req.params.id);
    ensure(await canReadPlan(req.user, p), 404, 'Plan not found');
    const fileName = (p.source_file_name || `${p.title || 'diet-plan'}.xlsx`).replace(/(\.xlsx)+$/i, '.xlsx');
    let sheetName = p.title || 'Diet Plan';
    let rows = [];

    if (p.source_file_base64) {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.from(p.source_file_base64, 'base64'));
      const ws = wb.worksheets[0];
      if (ws) {
        sheetName = ws.name || sheetName;
        for (let r = 1; r <= ws.rowCount; r++) {
          const row = ws.getRow(r);
          const vals = [];
          for (let c = 1; c <= ws.columnCount; c++) {
            vals.push(cellText(row.getCell(c)).trim());
          }
          if (vals.some(Boolean)) rows.push(vals);
        }
      }
    }

    if (!rows.length) {
      const items = parseJson(p.items, []);
      const meals = [...new Set(items.map(i => i.meal))];
      rows.push(['Day', ...meals]);
      for (let dIdx = 0; dIdx < 7; dIdx++) {
        const dayItems = items.filter(i => i.day === dIdx);
        if (!dayItems.length) continue;
        rows.push([
          days[dIdx],
          ...meals.map(m =>
            dayItems
              .filter(i => i.meal === m)
              .map(i => (i.planned ? `${i.food} (${i.planned})` : i.food))
              .join(' + '),
          ),
        ]);
      }
    }

    res.json({ filename: fileName, sheetName, rows });
  } catch (err) { next(err); }
});

diet.put('/plans/:id/source-rows', admin, async (req, res, next) => {
  try {
    const p = await store.get(COLLECTIONS.DIET_PLANS, req.params.id);
    ensure(p, 404, 'Plan not found');
    const { rows } = z.object({
      rows: z.array(z.array(z.string().max(6000)).min(1).max(50)).min(2).max(30),
    }).parse(req.body);

    const headers = rows[0].map(h => String(h || '').trim());
    const dayCol = Math.max(0, headers.findIndex(h => h.toLowerCase() === 'day'));
    const items = [];
    const seen = new Set();

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      const label = String(row[dayCol] || '').trim();
      if (!label) continue;
      const day = days.findIndex(
        d => d.toLowerCase() === label.toLowerCase() || d.slice(0, 3).toLowerCase() === label.toLowerCase(),
      );
      ensure(day >= 0, 400, `Unrecognised day on row ${r + 1}: ${label}`);
      ensure(!seen.has(day), 400, `Duplicate ${label} row`);
      seen.add(day);

      for (let k = 0; k < headers.length; k++) {
        if (k === dayCol) continue;
        const source = String(row[k] || '').trim();
        if (!source) continue;
        const meal = headers[k];
        ensure(meal, 400, `Missing meal header in column ${k + 1}`);
        const parts = /water/i.test(meal) ? [source] : source.split(/\s*\+\s*/).filter(Boolean);
        parts.forEach(food =>
          items.push({ id: randomUUID(), day, meal, food, planned: '', source }),
        );
      }
    }
    ensure(items.length > 0 && items.length <= 500, 400, 'At least one meal item is required.');

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(p.title ? String(p.title).slice(0, 28) : 'Diet Plan');
    rows.forEach(r => ws.addRow(r));
    ws.columns.forEach((c, idx) => {
      c.width = idx === dayCol ? 15 : 32;
      c.alignment = { vertical: 'middle', wrapText: true };
    });
    const h = ws.getRow(1);
    h.height = 28;
    h.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0D7261' } };
    const buf = Buffer.from(await wb.xlsx.writeBuffer());

    await store.update(COLLECTIONS.DIET_PLANS, p.id, {
      items,
      source_file_base64: buf.toString('base64'),
      updated_at: new Date().toISOString(),
    });
    res.json({ ok: true, id: p.id, items, item_count: items.length });
  } catch (err) { next(err); }
});

diet.delete('/plans/:id', admin, async (req, res, next) => {
  try {
    const p = await store.get(COLLECTIONS.DIET_PLANS, req.params.id);
    ensure(p, 404, 'Plan not found');
    const recipients = await store.list(COLLECTIONS.DIET_RECIPIENTS);
    const matching = recipients.filter(r => r.plan_id === p.id);
    for (const r of matching) {
      await store.remove(COLLECTIONS.DIET_RECIPIENTS, r.id);
    }
    await store.remove(COLLECTIONS.DIET_PLANS, p.id);
    res.json({ ok: true, id: p.id, removed_recipients: matching.length });
  } catch (err) { next(err); }
});

export function extractWaterTargetMl(items = []) {
  for (const it of items) {
    if (!/water/i.test(String(it?.meal || ""))) continue;
    const text = `${it?.food || ""} ${it?.planned || ""}`;
    const literMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:liters?|litres?|l\b)/i);
    if (literMatch) {
      const ml = Math.round(parseFloat(literMatch[1]) * 1000);
      if (ml >= 250 && ml <= 12000) return ml;
    }
    const mlMatch = text.match(/(\d+(?:\.\d+)?)\s*ml\b/i);
    if (mlMatch) {
      const ml = Math.round(parseFloat(mlMatch[1]));
      if (ml >= 250 && ml <= 12000) return ml;
    }
  }
  return null;
}

diet.get('/today', async (req, res, next) => {
  try {
    ensure(req.user.role === 'client', 403, 'Client access required');
    const d = date.parse(req.query.date || todayIST());
    const p = await visiblePlan(req.user, d);
    const r = p && await store.get(COLLECTIONS.DIET_REPORTS, `${p.id}_${req.user.id}_${d}`);
    const todayItems = p ? p.items.filter(i => i.day === weekday(d)) : [];
    const excelWaterMl = extractWaterTargetMl(todayItems);
    const careProfile = await store.get(COLLECTIONS.CARE_PROFILES, req.user.id);
    const profileWaterL = careProfile?.data?.targets?.water ?? null;
    const waterTargetMl =
      excelWaterMl ?? (profileWaterL != null ? Math.round(Number(profileWaterL) * 1000) : 2500);
    res.json({
      date: d,
      plan: p ? { ...p, items: todayItems } : null,
      report: r ? { ...r, entries: parseJson(r.entries, []), extras: parseJson(r.extras, []) } : null,
      water_target_ml: waterTargetMl,
    });
  } catch (err) { next(err); }
});

const nutrient = z.number().nonnegative().max(100000).nullable().optional();
const imageStr = z.string().max(700000).refine(s => !s || /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(s), 'Upload a JPG, PNG or WebP image').optional();
const sideFood = z.object({ food: z.string().max(300), quantity: z.number().positive().max(100000).nullable().optional(), unit: z.enum(['g', 'ml', 'piece', 'cup', 'tbsp', 'tsp', 'serving', 'liter']).default('g') });
const entry = z.object({ id: z.string(), status: z.enum(['planned', 'changed', 'skipped']), quantity: z.number().positive().max(100000).nullable().default(null), unit: z.enum(['g', 'ml', 'piece', 'cup', 'tbsp', 'tsp', 'serving', 'liter']).default('g'), note: z.string().max(1000).default(''), replacement_food: z.string().max(1000).optional(), side_foods: z.array(sideFood).max(15).optional(), calories: nutrient, protein: nutrient, carbs: nutrient, fat: nutrient, fiber: nutrient, image: imageStr }).refine(x => x.status !== 'changed' || x.quantity !== null, 'Enter actual quantity');
const extra = z.object({ food: text, quantity: z.number().positive().max(100000), unit: z.enum(['g', 'ml', 'piece', 'cup', 'tbsp', 'tsp', 'serving', 'liter']), calories: nutrient, protein: nutrient, carbs: nutrient, fat: nutrient, fiber: nutrient, note: z.string().max(1000).optional(), image: imageStr });

diet.put('/report', async (req, res, next) => {
  try {
    ensure(req.user.role === 'client', 403, 'Client access required');
    const b = z.object({ date, plan_id: z.string(), submit: z.boolean(), entries: z.array(entry).max(500), extras: z.array(extra).max(30) }).parse(req.body);
    ensure(b.date <= todayIST(), 400, 'Future reports cannot be saved');
    const p = await visiblePlan(req.user, b.date);
    ensure(p && p.id === b.plan_id, 403, 'No assigned plan for this date');
    const expected = p.items.filter(i => i.day === weekday(b.date));
    ensure(expected.length, 400, 'No meals planned on this date');
    ensure(new Set(b.entries.map(e => e.id)).size === b.entries.length && b.entries.every(e => expected.some(i => i.id === e.id)), 400, 'Invalid or duplicate food entries');
    if (b.submit) ensure(b.entries.length === expected.length, 400, 'Choose a status for every food before submitting');
    const reportId = `${p.id}_${req.user.id}_${b.date}`;
    const old = await store.get(COLLECTIONS.DIET_REPORTS, reportId);
    ensure(!old?.submitted_at, 409, 'Report already submitted and locked');
    const now = new Date().toISOString();

    const enrichedEntries = await Promise.all(
      b.entries.map(async (en) => {
        if (en.status === 'skipped') return en;
        const hasAnyMacro =
          en.calories != null ||
          en.protein != null ||
          en.carbs != null ||
          en.fat != null ||
          en.fiber != null;
        if (hasAnyMacro) return en;
        const planItem = expected.find((i) => i.id === en.id);
        const targetFood = formatChangedMealText(en, planItem);
        const calc = await resolveMealTextNutrition(targetFood, en.quantity, en.unit);
        if (!calc) return en;
        return {
          ...en,
          calories: calc.calories,
          protein: calc.protein,
          carbs: calc.carbs,
          fat: calc.fat,
          fiber: calc.fiber,
        };
      }),
    );

    const enrichedExtras = await Promise.all(
      b.extras.map(async (ex) => {
        const hasAnyMacro =
          ex.calories != null ||
          ex.protein != null ||
          ex.carbs != null ||
          ex.fat != null ||
          ex.fiber != null;
        if (hasAnyMacro) return ex;
        const calc = await resolveMealTextNutrition(ex.food, ex.quantity, ex.unit);
        if (!calc) return ex;
        return {
          ...ex,
          calories: calc.calories,
          protein: calc.protein,
          carbs: calc.carbs,
          fat: calc.fat,
          fiber: calc.fiber,
        };
      }),
    );

    await store.set(COLLECTIONS.DIET_REPORTS, reportId, {
      id: reportId,
      plan_id: p.id,
      user_id: req.user.id,
      date: b.date,
      entries: enrichedEntries,
      extras: enrichedExtras,
      submitted_at: b.submit ? now : null,
      updated_at: now,
    });
    res.json({ ok: true, submitted_at: b.submit ? now : null });
  } catch (err) { next(err); }
});

diet.put('/report/photo', async (req, res, next) => {
  try {
    ensure(req.user.role === 'client', 403, 'Client access required');
    const b = z.object({
      date,
      plan_id: z.string().min(1).max(100),
      entry_id: z.string().min(1).max(100).optional(),
      extra_index: z.number().int().min(0).max(29).optional(),
      image: imageStr.nullable(),
    }).refine(
      x => Boolean(x.entry_id) !== (x.extra_index !== undefined),
      'Specify either entry_id or extra_index',
    ).parse(req.body);

    ensure(b.date <= todayIST(), 400, 'Future reports cannot be updated');
    const p = await visiblePlan(req.user, b.date);
    ensure(p && p.id === b.plan_id, 403, 'No assigned plan for this date');

    const reportId = `${p.id}_${req.user.id}_${b.date}`;
    const existing = await store.get(COLLECTIONS.DIET_REPORTS, reportId);
    ensure(existing, 404, 'Submit or save a report first before updating meal photos');

    const entries = parseJson(existing.entries, []);
    const extras = parseJson(existing.extras, []);
    let found = false;

    if (b.entry_id) {
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].id === b.entry_id) {
          const nextEntry = { ...entries[i] };
          if (b.image) nextEntry.image = b.image;
          else delete nextEntry.image;
          entries[i] = nextEntry;
          found = true;
          break;
        }
      }
    } else if (b.extra_index !== undefined && extras[b.extra_index]) {
      const nextExtra = { ...extras[b.extra_index] };
      if (b.image) nextExtra.image = b.image;
      else delete nextExtra.image;
      extras[b.extra_index] = nextExtra;
      found = true;
    }

    ensure(found, 404, 'Meal entry not found in report');

    const now = new Date().toISOString();
    await store.set(COLLECTIONS.DIET_REPORTS, reportId, {
      ...existing,
      entries,
      extras,
      updated_at: now,
    });

    const chartKey = `${req.user.id}_${b.date}`;
    const existingChart = await store.get(COLLECTIONS.CARE_CHARTS, chartKey);
    if (existingChart && b.entry_id) {
      const chartObj = parseJson(existingChart.data, {});
      if (Array.isArray(chartObj?.rows)) {
        let chartChanged = false;
        chartObj.rows = chartObj.rows.map((r) => {
          if (r.id === b.entry_id) {
            chartChanged = true;
            return { ...r, image: b.image || null };
          }
          return r;
        });
        if (chartChanged) {
          await store.set(COLLECTIONS.CARE_CHARTS, chartKey, {
            ...existingChart,
            data: JSON.stringify(chartObj),
            updated_at: now,
          });
        }
      }
    }

    res.json({ ok: true, updated_at: now, image: b.image || null });
  } catch (err) { next(err); }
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

diet.post('/food-scan', async (req, res, next) => {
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
          res.set('Cache-Control', 'no-store');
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
        ].join(' '),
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
    res.set('Cache-Control', 'no-store');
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
    ensure(req.user.role === 'client' || req.user.role === 'admin', 403, 'Portal access required');
    const { query, quantity, unit } = z.object({
      query: z.string().trim().min(1).max(300),
      quantity: z.number().positive().max(100000).optional(),
      unit: z.string().max(30).optional(),
    }).parse(req.body);

    const indbMatch = await resolveMealTextNutrition(query, quantity ?? 100, unit || 'g');
    if (indbMatch && indbMatch.matchedFoods?.length) {
      res.set('Cache-Control', 'no-store');
      return res.json({
        success: true,
        data: {
          isFood: true,
          foodName: indbMatch.matchedFoods.map((m) => m.name).join(', '),
          portionGrams: indbMatch.weightGrams || 100,
          calories: indbMatch.calories,
          protein: indbMatch.protein,
          carbs: indbMatch.carbs,
          fat: indbMatch.fat,
          fiber: indbMatch.fiber,
          confidence: 0.96,
          assumptions: [`Matched Indian Nutrient Databank (INDB): ${indbMatch.source}`],
          disclaimer: 'Calculated directly from the Indian Nutrient Databank (INDB). Missing values remain null.',
        },
      });
    }

    const result = await lookupFoodWithNutriScan(query);
    if (!result?.isFood) {
      return res.status(404).json({ error: `No nutrition match found for "${query}". Try e.g. idli, sambar, masala dosa, chapati, ash gourd.` });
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

async function reports(d, cat) {
  const [allPlans, allRecipients, allReports, allUsers] = await Promise.all([
    store.list(COLLECTIONS.DIET_PLANS),
    store.list(COLLECTIONS.DIET_RECIPIENTS),
    store.whereEq(COLLECTIONS.DIET_REPORTS, 'date', d),
    store.list(COLLECTIONS.USERS),
  ]);
  const userNameMap = new Map(allUsers.map(u => [u.id, u.name]));
  const matchingPlans = allPlans.filter(
    p => p.status === 'published' && p.week <= d && addDays(p.week, 6) >= d && (!cat || p.category_id === cat),
  );
  const reportMap = new Map(allReports.map(x => [`${x.plan_id}_${x.user_id}`, x]));

  const rows = [];
  for (const p of matchingPlans) {
    const planItems = parseJson(p.items, []).filter(i => i.day === weekday(d));
    const recs = allRecipients.filter(r => r.plan_id === p.id);
    for (const r of recs) {
      const x = reportMap.get(`${p.id}_${r.user_id}`);
      const liveName = String(userNameMap.get(r.user_id) || r.name || 'Client').trim() || 'Client';
      rows.push({
        plan_id: p.id,
        category_id: p.category_id,
        category_name: p.category_name,
        title: p.title,
        user_id: r.user_id,
        name: liveName,
        date: d,
        items: planItems,
        entries: x ? parseJson(x.entries, []) : [],
        extras: x ? parseJson(x.extras, []) : [],
        submitted_at: x?.submitted_at || null,
        updated_at: x?.updated_at || null,
      });
    }
  }
  return rows.sort((a, b) =>
    String(a.category_name).localeCompare(String(b.category_name)) ||
    String(a.name).localeCompare(String(b.name)),
  );
}

function exportRows(rs) {
  const rows = [['Date','User ID','Name','Category','Plan','Meal','Food','Planned quantity','Actual quantity','Unit','Status','Notes','Submitted at','Original plan cell','Replacement food','Calories (kcal)','Protein (g)','Carbs (g)','Fat (g)','Fiber (g)']];
  for (const r of rs) {
    for (const i of r.items) {
      const e = r.entries.find(e => e.id === i.id);
      const actualQty =
        e?.status === 'skipped'
          ? 0
          : e?.quantity != null
            ? e.quantity
            : '';
      const actualUnit =
        e?.quantity != null && e?.status !== 'skipped'
          ? e.unit || ''
          : '';
      const timeLabel = r.submitted_at || (e && r.updated_at ? `Updated ${r.updated_at}` : '');
      rows.push([
        r.date,
        r.user_id,
        r.name,
        r.category_name,
        r.title,
        i.meal,
        i.food,
        i.planned,
        actualQty,
        actualUnit,
        e?.status || 'Pending',
        e?.note || '',
        timeLabel,
        i.source,
        e?.replacement_food || '',
        e?.calories ?? '',
        e?.protein ?? '',
        e?.carbs ?? '',
        e?.fat ?? '',
        e?.fiber ?? '',
      ]);
    }
    for (const e of r.extras) {
      const timeLabel = r.submitted_at || (r.updated_at ? `Updated ${r.updated_at}` : '');
      rows.push([r.date, r.user_id, r.name, r.category_name, r.title, 'Extra', e.food, '', e.quantity, e.unit, 'Extra', e.note || '', timeLabel, '', '', e.calories ?? '', e.protein ?? '', e.carbs ?? '', e.fat ?? '', e.fiber ?? '']);
    }
  }
  return rows;
}

function resolveReportRange(period, refDate) {
  const d = date.parse(refDate || todayIST());
  if (period === 'week') {
    const start = addDays(d, -weekday(d));
    return { start, end: addDays(start, 6) };
  }
  if (period === 'month') {
    const [y, m] = d.split('-').map(Number);
    const start = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`;
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const end = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    return { start, end };
  }
  if (period === '6months') {
    const dt = new Date(`${d}T00:00:00Z`);
    dt.setUTCMonth(dt.getUTCMonth() - 6);
    return { start: dt.toISOString().slice(0, 10), end: d };
  }
  if (period === 'all') {
    return { start: '2020-01-01', end: '2099-12-31' };
  }
  return { start: d, end: d };
}

async function reportsForDateRange(startDate, endDate, cat = '', userId = '') {
  const [allPlans, allRecipients, allReports, allUsers, allProfiles] = await Promise.all([
    store.list(COLLECTIONS.DIET_PLANS),
    store.list(COLLECTIONS.DIET_RECIPIENTS),
    store.list(COLLECTIONS.DIET_REPORTS),
    store.list(COLLECTIONS.USERS),
    store.list(COLLECTIONS.CARE_PROFILES),
  ]);
  const userNameMap = new Map(allUsers.map(u => [u.id, u.name]));
  const joinedMap = new Map(
    allProfiles.map(cp => {
      const d = parseJson(cp.data, {});
      return [cp.user_id, d?.joined || null];
    }),
  );

  const matchingPlans = allPlans
    .filter(
      p =>
        p.status === 'published' &&
        addDays(p.week, 6) >= startDate &&
        p.week <= endDate &&
        (!cat || p.category_id === cat),
    )
    .sort((a, b) => String(a.week).localeCompare(String(b.week)));

  const reportMap = new Map(
    allReports
      .filter(x => x.date >= startDate && x.date <= endDate && (!userId || x.user_id === userId))
      .map(x => [`${x.plan_id}_${x.user_id}_${x.date}`, x]),
  );

  const rows = [];
  for (const p of matchingPlans) {
    const allItems = parseJson(p.items, []);
    const recs = allRecipients.filter(
      r => r.plan_id === p.id && (!userId || r.user_id === userId),
    );
    if (!recs.length) continue;

    for (let offset = 0; offset < 7; offset++) {
      const d = addDays(p.week, offset);
      if (d < startDate || d > endDate) continue;
      const planItems = allItems.filter(i => i.day === weekday(d));
      if (!planItems.length) continue;

      for (const r of recs) {
        const x = reportMap.get(`${p.id}_${r.user_id}_${d}`);
        const liveName = String(userNameMap.get(r.user_id) || r.name || 'Client').trim() || 'Client';
        const joined = joinedMap.get(r.user_id) || null;
        const progWeek = p.program_week ?? (joined ? weekNumber(joined, p.week) : null);
        rows.push({
          plan_id: p.id,
          program_week: progWeek,
          category_id: p.category_id,
          category_name: p.category_name,
          title: p.title,
          user_id: r.user_id,
          name: liveName,
          date: d,
          items: planItems,
          entries: x ? parseJson(x.entries, []) : [],
          extras: x ? parseJson(x.extras, []) : [],
          submitted_at: x?.submitted_at || null,
          updated_at: x?.updated_at || null,
        });
      }
    }
  }
  return rows.sort((a, b) =>
    String(a.date).localeCompare(String(b.date)) ||
    String(a.category_name).localeCompare(String(b.category_name)) ||
    String(a.name).localeCompare(String(b.name)),
  );
}

diet.get('/reports', admin, async (req, res, next) => {
  try {
    const d = date.parse(req.query.date || todayIST());
    let rs = await reports(d, req.query.category_id ? String(req.query.category_id) : '');
    if (req.query.user_id) rs = rs.filter(r => r.user_id === String(req.query.user_id));

    const enriched = await Promise.all(
      rs.map(async (r) => {
        const enrichedEntries = await Promise.all(
          (r.entries || []).map(async (en) => {
            if (en.status === 'skipped') return en;
            const hasAny =
              en.calories != null ||
              en.protein != null ||
              en.carbs != null ||
              en.fat != null ||
              en.fiber != null;
            if (hasAny) return en;
            const item = (r.items || []).find((i) => i.id === en.id);
            const targetFood = formatChangedMealText(en, item);
            const calc = await resolveMealTextNutrition(targetFood, en.quantity, en.unit);
            if (!calc) return en;
            return {
              ...en,
              calories: calc.calories,
              protein: calc.protein,
              carbs: calc.carbs,
              fat: calc.fat,
              fiber: calc.fiber,
              indb_source: calc.source,
            };
          }),
        );
        const enrichedExtras = await Promise.all(
          (r.extras || []).map(async (ex) => {
            const hasAny =
              ex.calories != null ||
              ex.protein != null ||
              ex.carbs != null ||
              ex.fat != null ||
              ex.fiber != null;
            if (hasAny) return ex;
            const calc = await resolveMealTextNutrition(ex.food, ex.quantity, ex.unit);
            if (!calc) return ex;
            return {
              ...ex,
              calories: calc.calories,
              protein: calc.protein,
              carbs: calc.carbs,
              fat: calc.fat,
              fiber: calc.fiber,
              indb_source: calc.source,
            };
          }),
        );
        return { ...r, entries: enrichedEntries, extras: enrichedExtras };
      }),
    );

    res.json(enriched);
  } catch (err) { next(err); }
});

diet.put('/reports/review', admin, async (req, res, next) => {
  try {
    const b = z.object({
      plan_id: z.string().min(1),
      user_id: z.string().min(1),
      date,
      submit: z.boolean().default(true),
      entries: z.array(entry).max(500).default([]),
      extras: z.array(extra).max(30).default([]),
    }).parse(req.body);

    const reportId = `${b.plan_id}_${b.user_id}_${b.date}`;
    const existing = await store.get(COLLECTIONS.DIET_REPORTS, reportId);
    const oldEntries = existing ? parseJson(existing.entries, []) : [];
    const oldExtras = existing ? parseJson(existing.extras, []) : [];

    const mergedEntries = b.entries.map(en => {
      const prev = oldEntries.find(x => x.id === en.id);
      return { ...en, image: en.image ?? prev?.image };
    });
    const mergedExtras = b.extras.map((ex, idx) => {
      const prev = oldExtras[idx];
      return { ...ex, image: ex.image ?? prev?.image };
    });

    const now = new Date().toISOString();
    const submittedAt = b.submit ? (existing?.submitted_at || now) : (existing?.submitted_at || null);

    await store.set(COLLECTIONS.DIET_REPORTS, reportId, {
      id: reportId,
      plan_id: b.plan_id,
      user_id: b.user_id,
      date: b.date,
      entries: mergedEntries,
      extras: mergedExtras,
      submitted_at: submittedAt,
      reviewed_by_admin: true,
      reviewed_at: now,
      updated_at: now,
    });

    // Sync verified nutrition & portions to CARE_CHARTS so "From your coach" shows them immediately
    const [planDoc, existingChart, careProfile] = await Promise.all([
      store.get(COLLECTIONS.DIET_PLANS, b.plan_id),
      store.get(COLLECTIONS.CARE_CHARTS, `${b.user_id}_${b.date}`),
      store.get(COLLECTIONS.CARE_PROFILES, b.user_id),
    ]);
    const planItems = planDoc ? parseJson(planDoc.items, []) : [];
    const careRows = [];
    for (const en of mergedEntries) {
      if (en.status === 'skipped') continue;
      const item = planItems.find(it => it.id === en.id);
      const hasAnyMacro =
        en.calories != null ||
        en.protein != null ||
        en.carbs != null ||
        en.fat != null ||
        en.fiber != null;
      if (!hasAnyMacro && en.quantity == null && !en.image && !en.replacement_food) continue;
      const changedText = en.status === 'changed' ? formatChangedMealText(en, item) : '';
      careRows.push({
        id: en.id || randomUUID(),
        food: changedText || item?.food || 'Meal',
        portion: en.quantity != null ? `${en.quantity} ${en.unit || ''}`.trim() : item?.planned || '',
        servings: 1,
        image: en.image || null,
        calories: en.calories ?? null,
        protein: en.protein ?? null,
        fat: en.fat ?? null,
        carbs: en.carbs ?? null,
        fiber: en.fiber ?? null,
      });
    }
    for (const ex of mergedExtras) {
      careRows.push({
        id: randomUUID(),
        food: ex.food,
        portion: `${ex.quantity} ${ex.unit}`.trim(),
        servings: 1,
        image: ex.image || null,
        calories: ex.calories ?? null,
        protein: ex.protein ?? null,
        fat: ex.fat ?? null,
        carbs: ex.carbs ?? null,
        fiber: ex.fiber ?? null,
      });
    }

    const oldChartData = existingChart?.data
      ? (typeof existingChart.data === 'string' ? JSON.parse(existingChart.data) : existingChart.data)
      : {};
    const profileData = careProfile?.data
      ? (typeof careProfile.data === 'string' ? JSON.parse(careProfile.data) : careProfile.data)
      : {};
    const targets = oldChartData?.targets || profileData?.targets || {
      calories_min: null,
      calories: null,
      protein: null,
      fat: null,
      carbs: null,
      fiber: null,
      water: null,
    };

    await store.set(COLLECTIONS.CARE_CHARTS, `${b.user_id}_${b.date}`, {
      id: `${b.user_id}_${b.date}`,
      user_id: b.user_id,
      date: b.date,
      version: Number(existingChart?.version || 0) + 1,
      published: b.submit ? true : Boolean(existingChart?.published),
      data: JSON.stringify({
        rows: careRows.slice(0, 100),
        targets,
        note: oldChartData?.note || '',
      }),
      updated_by: req.user.id,
      updated_at: now,
    });

    res.json({ ok: true, id: reportId, submitted_at: submittedAt, reviewed_at: now });
  } catch (err) { next(err); }
});

function fmtShortDate(iso) {
  const [y, m, d] = String(iso || '').split('-');
  if (!y || !m || !d) return String(iso || '');
  return `${d}/${m}/${y.slice(-2)}`;
}

async function groupedWorkbookResponse(res, reportRecords, filename) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'ChatHeal';
  wb.created = new Date();

  const statusColors = {
    Pending: { fill: 'FFFEF3C7', font: 'FF92400E' },
    Taken: { fill: 'FFDCFCE7', font: 'FF166534' },
    Changed: { fill: 'FFDBEAFE', font: 'FF1E40AF' },
    Skipped: { fill: 'FFFEE2E2', font: 'FF991B1B' },
    Extra: { fill: 'FFF3E8FF', font: 'FF6B21A8' },
  };
  const cellBorder = {
    top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
    right: { style: 'thin', color: { argb: 'FFE2E8F0' } },
  };

  const overview = wb.addWorksheet('Overview & All Weeks');
  const colWidths = [18, 26, 17, 44, 18, 17, 13, 24, 14, 12, 12, 11, 11];
  const centerCols = new Set([5, 6, 7, 9, 10, 11, 12, 13]);
  const setupColumns = (sheet) => {
    sheet.columns = colWidths.map((w, idx) => ({
      width: w,
      alignment: {
        vertical: 'middle',
        horizontal: centerCols.has(idx + 1) ? 'center' : 'left',
        wrapText: true,
      },
    }));
  };
  setupColumns(overview);

  if (!reportRecords.length) {
    const titleRow = overview.addRow(['ChatHeal · Weekly Diet & Adherence Report']);
    titleRow.height = 34;
    overview.mergeCells(1, 1, 1, 13);
    const tc = titleRow.getCell(1);
    tc.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FFFFFFFF' } };
    tc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F4C3A' } };
    tc.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

    overview.addRow([]).height = 10;
    const emptyRow = overview.addRow(['No diet report records found for this selected range.']);
    emptyRow.height = 28;
    emptyRow.font = { name: 'Calibri', size: 11, italic: true, color: { argb: 'FF64748B' } };
  } else {
    const byWeek = new Map();
    for (const r of reportRecords) {
      const wk = addDays(r.date, -weekday(r.date));
      if (!byWeek.has(wk)) byWeek.set(wk, []);
      byWeek.get(wk).push(r);
    }

    const sortedWeeks = Array.from(byWeek.keys()).sort();
    const uniqueClients = Array.from(new Set(reportRecords.map(r => r.name).filter(Boolean)));
    const clientBanner =
      uniqueClients.length === 1
        ? uniqueClients[0]
        : `${uniqueClients.length} Clients`;
    const firstDay = fmtShortDate(reportRecords[0].date);
    const lastDay = fmtShortDate(reportRecords[reportRecords.length - 1].date);

    // Top Executive Banner on Overview Sheet
    const titleRow = overview.addRow([`ChatHeal · ${clientBanner} · Week-Wise Diet Report`]);
    titleRow.height = 38;
    overview.mergeCells(titleRow.number, 1, titleRow.number, 13);
    const tCell = titleRow.getCell(1);
    tCell.font = { name: 'Calibri', size: 15, bold: true, color: { argb: 'FFFFFFFF' } };
    tCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F4C3A' } };
    tCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

    const metaRow = overview.addRow([
      `Client: ${clientBanner}   ·   Total Weeks: ${sortedWeeks.length}   ·   Range: ${firstDay} to ${lastDay}   ·   Generated: ${fmtShortDate(todayIST())}`,
    ]);
    metaRow.height = 24;
    overview.mergeCells(metaRow.number, 1, metaRow.number, 13);
    const mCell = metaRow.getCell(1);
    mCell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: 'FF0F4C3A' } };
    mCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F4F1' } };
    mCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

    overview.addRow([]).height = 12;

    // Week-wise Summary Table
    const sumBanner = overview.addRow(['WEEK-BY-WEEK SUMMARY']);
    sumBanner.height = 28;
    overview.mergeCells(sumBanner.number, 1, sumBanner.number, 11);
    const sbCell = sumBanner.getCell(1);
    sbCell.font = { name: 'Calibri', size: 12, bold: true, color: { argb: 'FFFFFFFF' } };
    sbCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0D7261' } };
    sbCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

    const sumHeaders = [
      'Week',
      'Date Range',
      'Package / Plan',
      'Planned Meals',
      'Taken',
      'Changed',
      'Skipped',
      'Pending',
      'Adherence %',
      'Calories (kcal)',
      'Protein (g)',
    ];
    const sumHeadRow = overview.addRow(sumHeaders);
    sumHeadRow.height = 28;
    sumHeadRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      if (colNumber > 11) return;
      cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF134E4A' } };
      cell.alignment = { vertical: 'middle', horizontal: colNumber >= 4 ? 'center' : 'left', wrapText: true };
      cell.border = cellBorder;
    });

    const weekStatsList = [];
    const round1 = (n) => Math.round(n * 10) / 10;

    sortedWeeks.forEach((wk, wkIdx) => {
      const wkRecords = byWeek.get(wk);
      const wkEnd = addDays(wk, 6);
      const progNums = wkRecords.map(r => Number(r.program_week)).filter(n => Number.isFinite(n) && n > 0);
      const weekNumLabel = progNums.length ? `Week ${progNums[0]}` : `Week ${wkIdx + 1}`;
      const displayWeekLabel = sortedWeeks.some((otherWk, j) => {
        if (j === wkIdx) return false;
        const otherProg = byWeek.get(otherWk).map(r => Number(r.program_week)).find(n => Number.isFinite(n) && n > 0);
        return otherProg && progNums[0] && otherProg === progNums[0];
      })
        ? `Week ${wkIdx + 1}`
        : weekNumLabel;

      const pkgNames = Array.from(new Set(wkRecords.map(r => r.category_name).filter(Boolean)));
      const pkgText = pkgNames.join(', ') || 'Diet Plan';

      let plannedCount = 0, takenCount = 0, changedCount = 0, skippedCount = 0, pendingCount = 0;
      let wkCal = 0, wkProt = 0, wkCarb = 0, wkFat = 0, wkFib = 0;

      for (const r of wkRecords) {
        for (const i of r.items) {
          plannedCount += 1;
          const e = r.entries.find(x => x.id === i.id);
          if (e?.status === 'planned') takenCount += 1;
          else if (e?.status === 'changed') changedCount += 1;
          else if (e?.status === 'skipped') skippedCount += 1;
          else pendingCount += 1;

          if (e && e.status !== 'skipped') {
            wkCal += Number(e.calories) || 0;
            wkProt += Number(e.protein) || 0;
            wkCarb += Number(e.carbs) || 0;
            wkFat += Number(e.fat) || 0;
            wkFib += Number(e.fiber) || 0;
          }
        }
        for (const ex of r.extras) {
          wkCal += Number(ex.calories) || 0;
          wkProt += Number(ex.protein) || 0;
          wkCarb += Number(ex.carbs) || 0;
          wkFat += Number(ex.fat) || 0;
          wkFib += Number(ex.fiber) || 0;
        }
      }

      const adherencePct = plannedCount > 0
        ? Math.round(((takenCount + changedCount) / plannedCount) * 100)
        : 0;

      weekStatsList.push({
        wk,
        wkEnd,
        label: displayWeekLabel,
        pkgText,
        plannedCount,
        takenCount,
        changedCount,
        skippedCount,
        pendingCount,
        adherencePct,
        wkCal: round1(wkCal),
        wkProt: round1(wkProt),
        wkCarb: round1(wkCarb),
        wkFat: round1(wkFat),
        wkFib: round1(wkFib),
        records: wkRecords,
      });

      const sRow = overview.addRow([
        displayWeekLabel,
        `${fmtShortDate(wk)} – ${fmtShortDate(wkEnd)}`,
        pkgText,
        plannedCount,
        takenCount,
        changedCount,
        skippedCount,
        pendingCount,
        `${adherencePct}%`,
        round1(wkCal),
        round1(wkProt),
      ]);
      sRow.height = 25;
      const zebra = wkIdx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC';
      sRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        if (colNumber > 11) return;
        cell.border = cellBorder;
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebra } };
        cell.font = { name: 'Calibri', size: 10.5, bold: colNumber === 1, color: { argb: colNumber === 1 ? 'FF0F4C3A' : 'FF1E293B' } };
        cell.alignment = { vertical: 'middle', horizontal: colNumber >= 4 ? 'center' : 'left', wrapText: true };
        if (colNumber === 9) {
          const good = adherencePct >= 80;
          const mid = adherencePct >= 50 && adherencePct < 80;
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: good ? 'FFDCFCE7' : mid ? 'FFFEF3C7' : 'FFFEE2E2' },
          };
          cell.font = {
            name: 'Calibri',
            size: 10.5,
            bold: true,
            color: { argb: good ? 'FF166534' : mid ? 'FF92400E' : 'FF991B1B' },
          };
        }
      });
    });

    // Helper to render Day-by-Day rows cleanly onto any worksheet
    const appendWeekDetailSection = (sheet, wsStats, includeWeekBanner = true) => {
      if (includeWeekBanner) {
        const bannerRow = sheet.addRow([
          `${wsStats.label.toUpperCase()}  ·  ${fmtShortDate(wsStats.wk)} to ${fmtShortDate(wsStats.wkEnd)}  ·  ${wsStats.pkgText}  (${wsStats.adherencePct}% Adherence · ${wsStats.wkCal} kcal)`,
        ]);
        bannerRow.height = 32;
        sheet.mergeCells(bannerRow.number, 1, bannerRow.number, 13);
        const bCell = bannerRow.getCell(1);
        bCell.font = { name: 'Calibri', size: 12.5, bold: true, color: { argb: 'FFFFFFFF' } };
        bCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0D7261' } };
        bCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        sheet.addRow([]).height = 8;
      }

      const byDate = new Map();
      for (const r of wsStats.records) {
        if (!byDate.has(r.date)) byDate.set(r.date, []);
        byDate.get(r.date).push(r);
      }

      const sortedDates = Array.from(byDate.keys()).sort();
      for (const d of sortedDates) {
        const dayName = days[weekday(d)] || d;
        const dayRow = sheet.addRow([`${dayName}  (${fmtShortDate(d)})`]);
        dayRow.height = 25;
        sheet.mergeCells(dayRow.number, 1, dayRow.number, 13);
        const dCell = dayRow.getCell(1);
        dCell.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF0F4C3A' } };
        dCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F4F1' } };
        dCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
        dCell.border = {
          top: { style: 'medium', color: { argb: 'FF99F6E4' } },
          bottom: { style: 'thin', color: { argb: 'FF99F6E4' } },
        };

        const headRow = sheet.addRow([
          'Client',
          'Package',
          'Meal',
          'Food',
          'Planned',
          'Actual Taken',
          'Status',
          'Notes',
          'Calories (kcal)',
          'Protein (g)',
          'Carbs (g)',
          'Fat (g)',
          'Fibre (g)',
        ]);
        headRow.height = 26;
        headRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
          cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: 'FFFFFFFF' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF134E4A' } };
          cell.alignment = {
            vertical: 'middle',
            horizontal: centerCols.has(colNumber) ? 'center' : 'left',
            wrapText: true,
          };
          cell.border = cellBorder;
        });

        let rowCounter = 0;
        let dayCal = 0, dayProt = 0, dayCarb = 0, dayFat = 0, dayFib = 0;

        for (const r of byDate.get(d)) {
          for (const i of r.items) {
            const e = r.entries.find(x => x.id === i.id);
            const st =
              e?.status === 'planned'
                ? 'Taken'
                : e?.status === 'changed'
                  ? 'Changed'
                  : e?.status === 'skipped'
                    ? 'Skipped'
                    : 'Pending';
            const actual =
              e?.status === 'skipped'
                ? 'Not eaten'
                : e?.quantity != null
                  ? `${e.quantity} ${e.unit || ''}`.trim()
                  : e?.status === 'planned'
                    ? 'As planned'
                    : '-';
            const ateText = formatChangedMealText(e, i);
            const foodText = e?.status === 'changed' && ateText
              ? `${i.food} (Ate: ${ateText})`
              : i.food;
            if (e && e.status !== 'skipped') {
              dayCal += Number(e.calories) || 0;
              dayProt += Number(e.protein) || 0;
              dayCarb += Number(e.carbs) || 0;
              dayFat += Number(e.fat) || 0;
              dayFib += Number(e.fiber) || 0;
            }
            const vals = [
              r.name || 'Client',
              r.category_name || '',
              i.meal,
              foodText,
              i.planned || '-',
              actual,
              st,
              e?.note || '',
              e?.calories ?? '',
              e?.protein ?? '',
              e?.carbs ?? '',
              e?.fat ?? '',
              e?.fiber ?? '',
            ];
            const row = sheet.addRow(vals);
            row.height = calcRowHeight(vals, colWidths);
            const zebra = rowCounter % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC';
            rowCounter += 1;
            row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
              cell.border = cellBorder;
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebra } };
              cell.font = { name: 'Calibri', size: 10.5, color: { argb: 'FF1E293B' } };
              cell.alignment = {
                vertical: 'middle',
                horizontal: centerCols.has(colNumber) ? 'center' : 'left',
                wrapText: true,
              };
              if (colNumber === 3) {
                cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: 'FF0F4C3A' } };
              }
              if (colNumber === 7) {
                const badge = statusColors[st];
                if (badge) {
                  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: badge.fill } };
                  cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: badge.font } };
                }
              }
            });
          }
          for (const e of r.extras) {
            dayCal += Number(e.calories) || 0;
            dayProt += Number(e.protein) || 0;
            dayCarb += Number(e.carbs) || 0;
            dayFat += Number(e.fat) || 0;
            dayFib += Number(e.fiber) || 0;
            const vals = [
              r.name || 'Client',
              r.category_name || '',
              'Extra',
              e.food,
              '-',
              `${e.quantity} ${e.unit}`.trim(),
              'Extra',
              e.note || '',
              e.calories ?? '',
              e.protein ?? '',
              e.carbs ?? '',
              e.fat ?? '',
              e.fiber ?? '',
            ];
            const row = sheet.addRow(vals);
            row.height = calcRowHeight(vals, colWidths);
            const zebra = rowCounter % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC';
            rowCounter += 1;
            row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
              cell.border = cellBorder;
              cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebra } };
              cell.font = { name: 'Calibri', size: 10.5, color: { argb: 'FF1E293B' } };
              cell.alignment = {
                vertical: 'middle',
                horizontal: centerCols.has(colNumber) ? 'center' : 'left',
                wrapText: true,
              };
              if (colNumber === 7) {
                const badge = statusColors.Extra;
                cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: badge.fill } };
                cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: badge.font } };
              }
            });
          }
        }

        // Daily Subtotal Row
        const totRow = sheet.addRow([
          '',
          '',
          '',
          `${dayName} Daily Total`,
          '',
          '',
          '',
          '',
          round1(dayCal),
          round1(dayProt),
          round1(dayCarb),
          round1(dayFat),
          round1(dayFib),
        ]);
        totRow.height = 24;
        totRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
          cell.border = cellBorder;
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0FDF9' } };
          cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: 'FF0F4C3A' } };
          cell.alignment = {
            vertical: 'middle',
            horizontal: colNumber === 4 ? 'right' : centerCols.has(colNumber) ? 'center' : 'left',
          };
        });

        sheet.addRow([]).height = 10;
      }
      sheet.addRow([]).height = 14;
    };

    overview.addRow([]).height = 14;
    overview.addRow([]).height = 8;

    const usedTabNames = new Set(['Overview & All Weeks']);
    for (const wsStats of weekStatsList) {
      appendWeekDetailSection(overview, wsStats, true);

      // Add dedicated Sheet Tab for each Week (e.g. "Week 1 (14-12)")
      const shortWkStart = fmtShortDate(wsStats.wk).slice(0, 5).replace(/\//g, '-');
      let tabName = `${wsStats.label} (${shortWkStart})`.slice(0, 31);
      let suffix = 2;
      while (usedTabNames.has(tabName)) {
        tabName = `${wsStats.label} (${shortWkStart}) ${suffix}`.slice(0, 31);
        suffix += 1;
      }
      usedTabNames.add(tabName);

      const wkSheet = wb.addWorksheet(tabName);
      setupColumns(wkSheet);

      const wkBanner = wkSheet.addRow([
        `ChatHeal · ${clientBanner} · ${wsStats.label} Report (${fmtShortDate(wsStats.wk)} to ${fmtShortDate(wsStats.wkEnd)})`,
      ]);
      wkBanner.height = 36;
      wkSheet.mergeCells(wkBanner.number, 1, wkBanner.number, 13);
      const wbc = wkBanner.getCell(1);
      wbc.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FFFFFFFF' } };
      wbc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F4C3A' } };
      wbc.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      const kpiRow = wkSheet.addRow([
        `Package: ${wsStats.pkgText}   ·   Taken: ${wsStats.takenCount}/${wsStats.plannedCount}   ·   Changed: ${wsStats.changedCount}   ·   Adherence: ${wsStats.adherencePct}%   ·   Week Calories: ${wsStats.wkCal} kcal   ·   Protein: ${wsStats.wkProt}g`,
      ]);
      kpiRow.height = 24;
      wkSheet.mergeCells(kpiRow.number, 1, kpiRow.number, 13);
      const kpiCell = kpiRow.getCell(1);
      kpiCell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: 'FF0F4C3A' } };
      kpiCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F4F1' } };
      kpiCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      wkSheet.addRow([]).height = 10;
      appendWeekDetailSection(wkSheet, wsStats, false);
      wkSheet.views = [{ state: 'frozen', ySplit: 2 }];
    }

    overview.views = [{ state: 'frozen', ySplit: 2 }];
  }

  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${filename}.xlsx"`,
    'Cache-Control': 'no-store',
  });
  res.send(Buffer.from(await wb.xlsx.writeBuffer()));
}

diet.get('/reports.xlsx', admin, async (req, res, next) => {
  try {
    const period = z.enum(['day', 'week', 'month', '6months', 'all']).default('day').parse(req.query.period || 'day');
    const d = date.parse(req.query.date || todayIST());
    const cat = req.query.category_id ? String(req.query.category_id) : '';
    const userId = req.query.user_id ? String(req.query.user_id) : '';

    if (period === 'day') {
      let rs = await reports(d, cat);
      if (userId) rs = rs.filter(r => r.user_id === userId);
      const userDoc = userId ? await store.get(COLLECTIONS.USERS, userId) : null;
      const clientNameRaw = rs[0]?.name || userDoc?.name || '';
      const clientSlug = userId && clientNameRaw
        ? clientNameRaw.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'Client'
        : 'ChatHeal';
      return await workbookResponse(res, exportRows(rs), `${clientSlug}-daily-${d}`);
    }

    const { start, end } = resolveReportRange(period, d);
    const rs = await reportsForDateRange(start, end, cat, userId);
    const userDoc = userId ? await store.get(COLLECTIONS.USERS, userId) : null;
    const rangeNameRaw = rs[0]?.name || userDoc?.name || '';
    const rangeClient = userId && rangeNameRaw
      ? rangeNameRaw.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'Client'
      : 'ChatHeal';
    const fileLabel = period === 'all' ? `${rangeClient}-all-reports` : `${rangeClient}-${period}-${start}-to-${end}`;
    await groupedWorkbookResponse(res, rs, fileLabel);
  } catch (err) { next(err); }
});

diet.post('/reports/clear', admin, async (req, res, next) => {
  try {
    const body = z.object({
      period: z.enum(['day', 'week', 'month', '6months', 'all']),
      date: date.optional(),
      category_id: z.string().optional(),
      user_id: z.string().optional(),
    }).parse(req.body || {});

    const { start, end } = resolveReportRange(body.period, body.date || todayIST());
    const cat = String(body.category_id || '').trim();
    const userId = String(body.user_id || '').trim();

    let allowedUserIds = null;
    if (userId) {
      allowedUserIds = new Set([userId]);
    } else if (cat) {
      const members = await store.whereEq(COLLECTIONS.DIET_MEMBERS, 'category_id', cat);
      allowedUserIds = new Set(members.map(m => m.user_id));
    }

    const matchesFilter = (row) =>
      typeof row.date === 'string' &&
      row.date >= start &&
      row.date <= end &&
      (!allowedUserIds || allowedUserIds.has(row.user_id));

    const [allReports, allCharts, allWellness, allLogs] = await Promise.all([
      store.list(COLLECTIONS.DIET_REPORTS),
      store.list(COLLECTIONS.CARE_CHARTS),
      store.list(COLLECTIONS.CARE_WELLNESS),
      store.list(COLLECTIONS.FOOD_LOGS),
    ]);

    let clearedReports = 0;
    let clearedCharts = 0;
    let clearedWellness = 0;
    let clearedLogs = 0;

    for (const r of allReports) {
      if (matchesFilter(r) && (await store.remove(COLLECTIONS.DIET_REPORTS, r.id))) {
        clearedReports += 1;
      }
    }
    for (const c of allCharts) {
      if (matchesFilter(c) && (await store.remove(COLLECTIONS.CARE_CHARTS, c.id))) {
        clearedCharts += 1;
      }
    }
    for (const w of allWellness) {
      if (matchesFilter(w) && (await store.remove(COLLECTIONS.CARE_WELLNESS, w.id))) {
        clearedWellness += 1;
      }
    }
    for (const l of allLogs) {
      if (matchesFilter(l) && (await store.remove(COLLECTIONS.FOOD_LOGS, l.id))) {
        clearedLogs += 1;
      }
    }

    res.json({
      ok: true,
      period: body.period,
      start_date: start,
      end_date: end,
      cleared: {
        reports: clearedReports,
        charts: clearedCharts,
        wellness: clearedWellness,
        logs: clearedLogs,
      },
    });
  } catch (err) { next(err); }
});

diet.get('/analytics', async (req, res, next) => {
  try {
    const targetId = req.user.role === 'admin' ? String(req.query.user_id || req.user.id) : req.user.id;
    const d = date.parse(req.query.date || todayIST());
    const dayDates = Array.from({ length: 7 }, (_, idx) => addDays(d, idx - 6));
    const [userReports, allPlans, userLogs] = await Promise.all([
      store.whereEq(COLLECTIONS.DIET_REPORTS, 'user_id', targetId),
      store.list(COLLECTIONS.DIET_PLANS),
      store.whereEq(COLLECTIONS.FOOD_LOGS, 'user_id', targetId),
    ]);
    const planMap = new Map(allPlans.map(p => [p.id, p]));
    const foodMap = new Map();

    const dietRows = userReports
      .filter(r => r.date >= dayDates[0] && r.date <= d)
      .map(r => ({ ...r, plan_items: planMap.get(r.plan_id)?.items || [] }));

    const logRows = [];
    for (const l of userLogs.filter(x => x.date >= dayDates[0] && x.date <= d)) {
      let f = foodMap.get(l.food_id);
      if (f === undefined) {
        f =
          (await getIndbFoodById(l.food_id)) ||
          (await store.get(COLLECTIONS.FOODS, l.food_id));
        foodMap.set(l.food_id, f || null);
      }
      if (!f) continue;
      logRows.push({
        date: l.date,
        grams: l.grams,
        calories: f.calories,
        protein: f.protein,
        carbs: f.carbs,
        fat: f.fat,
        fiber: f.fiber,
      });
    }

    const daysData = await Promise.all(dayDates.map(async (dayDate) => {
      let calories = 0, protein = 0, carbs = 0, fat = 0, fiber = 0, hasReport = false, submitted = false;
      for (const r of dietRows.filter(x => x.date === dayDate)) {
        hasReport = true;
        if (r.submitted_at) submitted = true;
        const planItems = parseJson(r.plan_items, []);
        const entries = parseJson(r.entries, []);
        const extras = parseJson(r.extras, []);
        for (const e of entries) {
          if (e.status === 'skipped') continue;
          const hasManual = e.calories != null || e.protein != null || e.carbs != null || e.fat != null || e.fiber != null;
          if (hasManual) {
            calories += Number(e.calories) || 0;
            protein += Number(e.protein) || 0;
            carbs += Number(e.carbs) || 0;
            fat += Number(e.fat) || 0;
            fiber += Number(e.fiber) || 0;
          } else {
            const pItem = planItems.find(pi => pi.id === e.id);
            const foodText = formatChangedMealText(e, pItem);
            const est = await resolveMealTextNutrition(foodText, e.quantity, e.unit);
            if (est) {
              calories += est.calories || 0;
              protein += est.protein || 0;
              carbs += est.carbs || 0;
              fat += est.fat || 0;
              fiber += est.fiber || 0;
            }
          }
        }
        for (const ex of extras) {
          const hasManual = ex.calories != null || ex.protein != null || ex.carbs != null || ex.fat != null || ex.fiber != null;
          if (hasManual) {
            calories += Number(ex.calories) || 0;
            protein += Number(ex.protein) || 0;
            carbs += Number(ex.carbs) || 0;
            fat += Number(ex.fat) || 0;
            fiber += Number(ex.fiber) || 0;
          } else {
            const est = await resolveMealTextNutrition(ex.food, ex.quantity, ex.unit);
            if (est) {
              calories += est.calories || 0;
              protein += est.protein || 0;
              carbs += est.carbs || 0;
              fat += est.fat || 0;
              fiber += est.fiber || 0;
            }
          }
        }
      }
      for (const l of logRows.filter(x => x.date === dayDate)) {
        const factor = (Number(l.grams) || 0) / 100;
        calories += (Number(l.calories) || 0) * factor;
        protein += (Number(l.protein) || 0) * factor;
        carbs += (Number(l.carbs) || 0) * factor;
        fat += (Number(l.fat) || 0) * factor;
        fiber += (Number(l.fiber) || 0) * factor;
      }
      return {
        date: dayDate,
        calories: Math.round(calories),
        protein: Math.round(protein),
        carbs: Math.round(carbs),
        fat: Math.round(fat),
        fiber: Math.round(fiber),
        hasReport,
        submitted,
      };
    }));

    const totals = daysData.reduce((acc, cur) => ({
      calories: acc.calories + cur.calories,
      protein: acc.protein + cur.protein,
      carbs: acc.carbs + cur.carbs,
      fat: acc.fat + cur.fat,
      fiber: acc.fiber + cur.fiber,
    }), { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 });

    const activeDays = daysData.filter(x => x.calories > 0 || x.protein > 0 || x.carbs > 0 || x.fat > 0 || x.fiber > 0 || x.hasReport).length || 1;
    const averages = {
      calories: Math.round(totals.calories / activeDays),
      protein: Math.round(totals.protein / activeDays),
      carbs: Math.round(totals.carbs / activeDays),
      fat: Math.round(totals.fat / activeDays),
      fiber: Math.round(totals.fiber / activeDays),
    };
    const targets = await planTargetsForDate(targetId, d);
    res.json({ date: d, targets, today: daysData[daysData.length - 1], week: { days: daysData, totals, averages, activeDays } });
  } catch (err) { next(err); }
});

diet.get('/my-report.xlsx', async (req, res, next) => {
  try {
    ensure(req.user.role === 'client', 403, 'Client access required');
    const d = date.parse(req.query.date);
    const [recipients, allPlans, userReports, liveUser] = await Promise.all([
      store.whereEq(COLLECTIONS.DIET_RECIPIENTS, 'user_id', req.user.id),
      store.list(COLLECTIONS.DIET_PLANS),
      store.whereEq(COLLECTIONS.DIET_REPORTS, 'user_id', req.user.id),
      store.get(COLLECTIONS.USERS, req.user.id),
    ]);

    const recMap = new Map(recipients.map(r => [r.plan_id, r]));
    const matchingPlans = allPlans
      .filter(p => recMap.has(p.id) && p.status === 'published' && p.week <= d && addDays(p.week, 6) >= d)
      .sort((a, b) => String(b.published_at || '').localeCompare(String(a.published_at || '')));

    const dateReports = userReports.filter(x => x.date === d && x.submitted_at);
    const reportByPlan = new Map(dateReports.map(x => [x.plan_id, x]));
    const clientName =
      String(liveUser?.name || req.user.name || recipients[0]?.name || 'Client').trim() || 'Client';

    const rs = [];
    for (const p of matchingPlans) {
      const x = reportByPlan.get(p.id);
      if (!x) continue;
      rs.push({
        plan_id: p.id,
        category_id: p.category_id,
        category_name: p.category_name,
        title: p.title,
        user_id: req.user.id,
        name: clientName,
        date: d,
        items: parseJson(p.items, []).filter(i => i.day === weekday(d)),
        entries: parseJson(x.entries, []),
        extras: parseJson(x.extras, []),
        submitted_at: x.submitted_at || null,
        updated_at: x.updated_at || null,
      });
    }

    if (!rs.length && dateReports.length) {
      const planMap = new Map(allPlans.map(p => [p.id, p]));
      for (const x of dateReports) {
        const p = planMap.get(x.plan_id);
        if (!p) continue;
        rs.push({
          plan_id: p.id,
          category_id: p.category_id,
          category_name: p.category_name,
          title: p.title,
          user_id: req.user.id,
          name: clientName,
          date: d,
          items: parseJson(p.items, []).filter(i => i.day === weekday(d)),
          entries: parseJson(x.entries, []),
          extras: parseJson(x.extras, []),
          submitted_at: x.submitted_at || null,
          updated_at: x.updated_at || null,
        });
      }
    }

    if (!rs.length) {
      const chartDoc = await store.get(COLLECTIONS.CARE_CHARTS, `${req.user.id}_${d}`);
      if (chartDoc?.published) {
        const chartObj = parseJson(chartDoc.data, {});
        const chartRows = Array.isArray(chartObj?.rows) ? chartObj.rows : [];
        if (chartRows.length) {
          rs.push({
            plan_id: `chart_${req.user.id}_${d}`,
            category_id: '',
            category_name: 'Verified Coach Chart',
            title: `Nutrition Chart ${d}`,
            user_id: req.user.id,
            name: clientName,
            date: d,
            items: chartRows.map((row, idx) => ({
              id: row.id || `c-${idx}`,
              meal: 'Verified Meal',
              food: row.food || 'Meal',
              planned: row.portion || '',
              source: 'Coach Verified',
            })),
            entries: chartRows.map((row, idx) => ({
              id: row.id || `c-${idx}`,
              status: 'planned',
              quantity: row.servings ?? 1,
              unit: row.portion || 'serving',
              calories: row.calories ?? null,
              protein: row.protein ?? null,
              carbs: row.carbs ?? null,
              fat: row.fat ?? null,
              fiber: row.fiber ?? null,
            })),
            extras: [],
            submitted_at: chartDoc.updated_at || new Date().toISOString(),
            updated_at: chartDoc.updated_at || null,
          });
        }
      }
    }

    ensure(rs.length, 404, 'No submitted report for this date');
    const safeFileClient =
      clientName.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'Client';
    await workbookResponse(res, exportRows(rs), `${safeFileClient}-food-report-${d}`);
  } catch (err) { next(err); }
});
