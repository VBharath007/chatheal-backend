export const PLAN_OPTIONS = [
  "Weight Loss Plan",
  "Hormone Balance Plan",
  "Gut Health Plan",
  "Therapeutic Nutrition Plan",
  "Muscle Gain Plan",
  "Weight Loss + Gut Health Plan",
  "Complete Wellness Plan",
  "Custom Diet & Nutrition Plan",
  "Diet Chart Only",
];

const CONDITION_LABELS = {
  pcod: "PCOD / PCOS",
  thyroid: "Thyroid Imbalance",
  diabetes: "Diabetes / Blood Sugar",
  cholesterol: "Cholesterol / Heart",
  fatty_liver: "Fatty Liver",
  weight: "Weight & Stubborn Fat",
  gut: "Gut Health & Bloating",
  fatigue: "Fatigue / Low Energy",
  hair_skin: "Hair Fall & Skin Concerns",
  hypertension: "Hypertension / BP",
  general: "None / General Vitality",
  other: "Other Condition",
};

const GOAL_LABELS = {
  fat_loss: "Targeted Weight & Fat Loss",
  muscle_tone: "Lean Toning & Strength",
  hormone_balance: "Hormonal Balance & Peace",
  gut_reset: "Gut Reset & Bloat Relief",
  restorative_sleep: "Restorative Sleep & Rejuvenation",
  disease_reversal: "Metabolic Disease Reversal",
  glowing_skin: "Glowing Skin & Vitality",
};

const DIET_LABELS = {
  veg: "Vegetarian",
  non_veg: "Non-Vegetarian",
  eggetarian: "Eggetarian",
  vegan: "Vegan",
  jain: "Jain / Sattvic",
};

function normalizeTokens(val) {
  if (Array.isArray(val)) {
    return val.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean);
  }
  if (typeof val === "string") {
    return val
      .split(/[,;]+/)
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
  }
  return [];
}

function extractConditionKeys(data = {}) {
  const raw = normalizeTokens(data.healthConditions);
  const text = `${data.otherCondition || ""} ${data.otherHealthConcerns || ""}`.toLowerCase();
  const keys = new Set(raw.filter((k) => k !== "general" && k !== "other"));
  if (text.includes("pcod") || text.includes("pcos")) keys.add("pcod");
  if (text.includes("thyroid")) keys.add("thyroid");
  if (text.includes("diabet") || text.includes("sugar") || text.includes("hba1c")) keys.add("diabetes");
  if (text.includes("cholesterol") || text.includes("lipid") || text.includes("heart")) keys.add("cholesterol");
  if (text.includes("liver")) keys.add("fatty_liver");
  if (text.includes("weight") || text.includes("fat")) keys.add("weight");
  if (text.includes("gut") || text.includes("bloat") || text.includes("ibs") || text.includes("acid") || text.includes("constipat")) keys.add("gut");
  if (text.includes("fatigue") || text.includes("energy")) keys.add("fatigue");
  if (text.includes("hair") || text.includes("skin")) keys.add("hair_skin");
  if (text.includes("bp") || text.includes("hypertension") || text.includes("pressure")) keys.add("hypertension");
  return [...keys];
}

function extractGoalKeys(data = {}) {
  const raw = normalizeTokens(data.wellnessGoals);
  const text = `${data.mainGoal || ""}`.toLowerCase();
  const keys = new Set(raw);
  if (text.includes("fat") || text.includes("weight loss")) keys.add("fat_loss");
  if (text.includes("muscle") || text.includes("tone") || text.includes("strength")) keys.add("muscle_tone");
  if (text.includes("hormon") || text.includes("pcod") || text.includes("pcos") || text.includes("cycle")) keys.add("hormone_balance");
  if (text.includes("gut") || text.includes("bloat") || text.includes("digest")) keys.add("gut_reset");
  if (text.includes("sleep") || text.includes("stress")) keys.add("restorative_sleep");
  if (text.includes("revers") || text.includes("liver") || text.includes("diabet") || text.includes("biomarker")) keys.add("disease_reversal");
  if (text.includes("skin") || text.includes("hair") || text.includes("glow")) keys.add("glowing_skin");
  return [...keys];
}

export function computeRuleBasedPlan(data = {}) {
  const conditions = extractConditionKeys(data);
  const goals = extractGoalKeys(data);
  const dietRaw = String(data.dietType || "veg").trim();
  const dietLabel = DIET_LABELS[dietRaw.toLowerCase()] || dietRaw || "Balanced";

  const has = (list, ...items) => items.some((x) => list.includes(x));
  const condSet = new Set(conditions);
  const goalSet = new Set(goals);

  const hasTherapeuticCond = has(conditions, "fatty_liver", "diabetes", "cholesterol", "hypertension");
  const hasHormone = has(conditions, "pcod", "thyroid") || has(goals, "hormone_balance");
  const hasGut = has(conditions, "gut") || has(goals, "gut_reset");
  const hasWeight = has(conditions, "weight") || has(goals, "fat_loss");
  const hasMuscle = has(goals, "muscle_tone");

  let recommendedPlan = "Custom Diet & Nutrition Plan";
  let rationale = `Tailored ${dietLabel} nutrition protocol aligned with your health profile and lifestyle goals.`;
  let focusHighlights = [`${dietLabel} Meal Structure`, "Personalized Macro Balance"];

  // Count distinct active clinical tracks (ignore supportive overlap when evaluating pure pairs)
  const distinctDomains = [
    hasTherapeuticCond || has(goals, "disease_reversal"),
    has(conditions, "pcod", "thyroid") || (has(goals, "hormone_balance") && !hasWeight && !hasGut),
    hasGut,
    hasWeight,
    hasMuscle,
  ].filter(Boolean).length;

  if (
    (conditions.length >= 2 && goals.length >= 2 && !(condSet.size === 2 && hasWeight && hasGut && !hasTherapeuticCond && !has(conditions, "pcod", "thyroid"))) ||
    distinctDomains >= 3
  ) {
    recommendedPlan = "Complete Wellness Plan";
    rationale = `Recommended for multi-condition & multi-goal care (${conditions.map((c) => CONDITION_LABELS[c] || c).join(", ") || "holistic health"}) with a ${dietLabel} protocol targeting sustained metabolic restoration.`;
    focusHighlights = ["Multi-System Care", `${dietLabel} Anti-Inflammatory Meals`, "Hormone & Gut Synergy"];
  } else if (
    (has(conditions, "fatty_liver", "diabetes", "cholesterol", "hypertension") && has(goals, "disease_reversal")) ||
    (hasTherapeuticCond && !hasWeight && !hasHormone)
  ) {
    recommendedPlan = "Therapeutic Nutrition Plan";
    rationale = `Clinically focused ${dietLabel} protocol designed for biomarker reversal and liver/metabolic marker stabilization.`;
    focusHighlights = ["Biomarker Reversal", "Low-Glycemic Hepatic Care", `${dietLabel} Whole Foods`];
  } else if (has(conditions, "pcod", "thyroid") || (has(goals, "hormone_balance") && !hasWeight && !hasGut)) {
    recommendedPlan = "Hormone Balance Plan";
    rationale = `Targeted endocrine-supportive ${dietLabel} nutrition to regulate cycles, insulin sensitivity, and thyroid metabolism.`;
    focusHighlights = ["Endocrine & Cycle Support", "Insulin-Balancing Meals", `${dietLabel} Micronutrients`];
  } else if (hasWeight && hasGut && !hasTherapeuticCond && !has(conditions, "pcod", "thyroid")) {
    recommendedPlan = "Weight Loss + Gut Health Plan";
    rationale = `Dual-action ${dietLabel} plan pairing gentle gut microbiome healing and bloat relief with sustainable fat loss.`;
    focusHighlights = ["De-Bloating Gut Protocol", "Sustainable Calorie Deficit", `${dietLabel} Fiber & Protein`];
  } else if (hasGut && !hasWeight && !hasTherapeuticCond) {
    recommendedPlan = "Gut Health Plan";
    rationale = `Microbiome-restorative ${dietLabel} nutrition crafted to calm acidity, IBS, and bloating while boosting nutrient absorption.`;
    focusHighlights = ["Microbiome Restoration", "Bloat & Acidity Relief", `${dietLabel} Gut-Friendly Meals`];
  } else if (hasWeight && !hasMuscle) {
    recommendedPlan = "Weight Loss Plan";
    rationale = `Structured calorie-calibrated ${dietLabel} fat-loss protocol built for stubborn fat and inch reduction without starvation.`;
    focusHighlights = ["Sustainable Fat Loss", "Satiety & High Fiber", `${dietLabel} Portion Calibration`];
  } else if (hasMuscle && !hasTherapeuticCond) {
    recommendedPlan = "Muscle Gain Plan";
    rationale = `Protein-prioritized ${dietLabel} strength and lean toning nutrition supporting muscle recovery and metabolic rate.`;
    focusHighlights = ["High-Bioavailability Protein", "Lean Muscle Recovery", `${dietLabel} Strength Fuel`];
  } else if (goals.length >= 2 || conditions.length >= 2) {
    recommendedPlan = "Complete Wellness Plan";
    rationale = `Integrated ${dietLabel} wellness chart addressing all selected health concerns and vitality goals together.`;
    focusHighlights = ["Holistic Wellness", `${dietLabel} Daily Nutrition`, "Root-Cause Balance"];
  }

  return {
    recommendedPlan,
    rationale,
    focusHighlights,
    source: "Clinical Rule Matrix",
  };
}

export async function recommendAssessmentPlan(data = {}) {
  const baseline = computeRuleBasedPlan(data);
  if (!process.env.GEMINI_API_KEY) return baseline;

  const conditions = extractConditionKeys(data).map((c) => CONDITION_LABELS[c] || c);
  const goals = extractGoalKeys(data).map((g) => GOAL_LABELS[g] || g);
  const dietRaw = String(data.dietType || "veg").trim();
  const dietLabel = DIET_LABELS[dietRaw.toLowerCase()] || dietRaw;

  const weightKg = parseFloat(data.weightKg || "0");
  const heightCm = parseFloat(data.heightCm || "0");
  const bmi =
    weightKg > 0 && heightCm > 0
      ? (weightKg / Math.pow(heightCm / 100, 2)).toFixed(1)
      : "Unknown";

  const prompt = [
    "You are Dietitian Sujitha C.'s clinical nutrition intake advisor for ChatHeal.",
    "Analyze Sections 03, 04, and 05 plus patient biometrics to recommend the single best nutrition plan.",
    "STRICT SELECTION MAPPING GUIDELINES:",
    "- Weight & Stubborn Fat + Fat Loss -> 'Weight Loss Plan'",
    "- PCOD/Thyroid + Hormonal Balance -> 'Hormone Balance Plan'",
    "- Gut Health & Bloating + Gut Reset -> 'Gut Health Plan'",
    "- Fatty Liver / Diabetes / Cholesterol / Hypertension + Metabolic Disease Reversal -> 'Therapeutic Nutrition Plan'",
    "- Lean Toning & Muscle Strength -> 'Muscle Gain Plan'",
    "- Weight Loss + Gut Reset together (without multiple chronic conditions) -> 'Weight Loss + Gut Health Plan'",
    "- Multiple Conditions (2+) + Multiple Goals (2+) -> 'Complete Wellness Plan'",
    "- Otherwise -> 'Custom Diet & Nutrition Plan'",
    "",
    `Patient Profile: Age=${data.age || "N/A"}, Gender=${data.gender || "N/A"}, Height=${data.heightCm || "N/A"}cm, Weight=${data.weightKg || "N/A"}kg, BMI=${bmi}`,
    `Section 03 (Health Background): ${conditions.join(", ") || "General Vitality"}${data.otherCondition ? ` | Extra: ${data.otherCondition}` : ""}`,
    `Section 04 (Food Preference / Diet): ${dietLabel}`,
    `Section 05 (Wellness Goals): ${goals.join(", ") || data.mainGoal || "General Wellness"}`,
    "Return JSON only matching the schema. Write rationale as 1-2 clear, encouraging clinical sentences factoring in their diet preference and selected conditions/goals.",
  ].join("\n");

  const allowedPlans = PLAN_OPTIONS.filter((p) => p !== "Diet Chart Only");
  const models = [
    ...new Set(
      [process.env.GEMINI_VISION_MODEL, "gemini-2.5-flash", "gemini-2.0-flash"].filter(
        Boolean,
      ),
    ),
  ];

  for (const model of models) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              thinkingConfig: { thinkingBudget: 0 },
              responseMimeType: "application/json",
              responseSchema: {
                type: "OBJECT",
                properties: {
                  recommendedPlan: {
                    type: "STRING",
                    enum: allowedPlans,
                  },
                  rationale: { type: "STRING" },
                  focusHighlights: {
                    type: "ARRAY",
                    items: { type: "STRING" },
                  },
                },
                required: ["recommendedPlan", "rationale", "focusHighlights"],
              },
            },
          }),
        },
      );
      if (!res.ok) continue;
      const json = await res.json().catch(() => ({}));
      const rawText = (json?.candidates?.[0]?.content?.parts || [])
        .filter((p) => p?.text && !p?.thought)
        .map((p) => p.text)
        .join("\n")
        .replace(/^```(?:json)?\s*|\s*```$/gi, "")
        .trim();
      if (!rawText) continue;
      const parsed = JSON.parse(rawText);
      if (allowedPlans.includes(parsed?.recommendedPlan)) {
        return {
          recommendedPlan: parsed.recommendedPlan,
          rationale: String(parsed.rationale || baseline.rationale).slice(0, 320),
          focusHighlights: Array.isArray(parsed.focusHighlights) && parsed.focusHighlights.length
            ? parsed.focusHighlights.slice(0, 4).map((x) => String(x).slice(0, 60))
            : baseline.focusHighlights,
          source: "Gemini AI Clinical Analysis",
        };
      }
    } catch {}
  }

  return baseline;
}
