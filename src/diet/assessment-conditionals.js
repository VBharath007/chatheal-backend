const DIET_NORMALIZE_MAP = {
  veg: "Vegetarian",
  vegetarian: "Vegetarian",
  non_veg: "Non-Vegetarian",
  "non-veg": "Non-Vegetarian",
  nonveg: "Non-Vegetarian",
  "non-vegetarian": "Non-Vegetarian",
  eggetarian: "Eggetarian",
  egg: "Eggetarian",
  vegan: "Vegan",
  jain: "Other",
  other: "Other",
};

export function normalizeDietType(raw) {
  const val = String(raw ?? "").trim();
  if (!val) return "";
  return DIET_NORMALIZE_MAP[val.toLowerCase()] || val;
}

export function allowsNonVegDiet(dietType) {
  const norm = normalizeDietType(dietType);
  return norm === "Non-Vegetarian" || norm === "Eggetarian" || norm === "Other";
}

export const CONDITIONAL_RULES = [
  { when: (f) => f.fallAsleepImmediately === "No", clear: { fallAsleepDuration: "" } },
  { when: (f) => f.takingMedicines === "Yes", clear: { medicinesDetails: "" } },
  { when: (f) => f.surgeries === "Yes", clear: { surgeriesDetails: "" } },
  { when: (f) => f.jointOrBodyPain === "Yes", clear: { painDetails: "" } },
  { when: (f) => f.meditation === "Yes", clear: { meditationFrequency: "" } },
  {
    when: (f) => f.exercise === "Yes",
    clear: {
      gym: "",
      gymDays: "",
      walking: "",
      walkingDuration: "",
      cardio: "",
      cardioType: "",
      yoga: "",
      yogaDays: "",
      otherSports: "",
    },
  },
  { when: (f) => f.exercise === "Yes" && f.gym === "Yes", clear: { gymDays: "" } },
  { when: (f) => f.exercise === "Yes" && f.walking === "Yes", clear: { walkingDuration: "" } },
  { when: (f) => f.exercise === "Yes" && f.cardio === "Yes", clear: { cardioType: "" } },
  { when: (f) => f.exercise === "Yes" && f.yoga === "Yes", clear: { yogaDays: "" } },
  { when: (f) => f.foodAllergies === "Yes", clear: { allergiesDetails: "" } },
  { when: (f) => normalizeDietType(f.dietType) === "Other", clear: { dietOtherDetails: "" } },
  { when: (f) => normalizeDietType(f.dietType) === "Vegan", clear: { veganDuration: "" } },
  { when: (f) => f.consumePlantProtein === "Yes", clear: { plantProteinDetails: "" } },
  {
    when: (f) => allowsNonVegDiet(f.dietType),
    clear: {
      nonVegFoods: [],
      nonVegOtherDetails: "",
      avoidNonVegSpecificDays: "",
      avoidNonVegDays: [],
    },
  },
  {
    when: (f) =>
      allowsNonVegDiet(f.dietType) &&
      Array.isArray(f.nonVegFoods) &&
      f.nonVegFoods.includes("Other"),
    clear: { nonVegOtherDetails: "" },
  },
  {
    when: (f) => allowsNonVegDiet(f.dietType) && f.avoidNonVegSpecificDays === "Yes",
    clear: { avoidNonVegDays: [] },
  },
  { when: (f) => f.drinkTea === "Yes", clear: { teaCups: "" } },
  { when: (f) => f.drinkCoffee === "Yes", clear: { coffeeCups: "" } },
  { when: (f) => f.addSugar === "Yes", clear: { sugarAmount: "" } },
  { when: (f) => f.snacksBetweenMeals === "Yes", clear: { snackTime: "" } },
  { when: (f) => f.difficultyFixedTiming === "Yes", clear: { difficultyTimingDetails: "" } },
];

export function sanitizeAssessmentConditionals(raw) {
  if (!raw || typeof raw !== "object") return raw;
  const next = { ...raw };

  const rawDiet = String(next.dietType ?? "").trim();
  if (rawDiet) {
    const normalized = normalizeDietType(rawDiet);
    if (rawDiet.toLowerCase() === "jain" && !String(next.dietOtherDetails ?? "").trim()) {
      next.dietOtherDetails = "Jain / Sattvic";
    }
    next.dietType = normalized;
  }

  // Preserve historical records that filled sub-activities before exercise toggle existed
  if (
    !next.exercise &&
    (next.gym === "Yes" ||
      next.walking === "Yes" ||
      next.cardio === "Yes" ||
      next.yoga === "Yes" ||
      String(next.otherSports ?? "").trim().length > 0)
  ) {
    next.exercise = "Yes";
  }

  for (const rule of CONDITIONAL_RULES) {
    if (!rule.when(next)) {
      for (const [key, emptyVal] of Object.entries(rule.clear)) {
        next[key] = Array.isArray(emptyVal) ? [] : emptyVal;
      }
    }
  }
  return next;
}
