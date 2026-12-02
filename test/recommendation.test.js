import { test } from "node:test";
import assert from "node:assert/strict";
import { computeRuleBasedPlan } from "../src/diet/plan-recommender.js";

test("clinical plan recommender matches user condition and goal matrix", () => {
  assert.equal(
    computeRuleBasedPlan({
      healthConditions: ["weight"],
      dietType: "veg",
      wellnessGoals: ["fat_loss"],
    }).recommendedPlan,
    "Weight Loss Plan",
  );

  assert.equal(
    computeRuleBasedPlan({
      healthConditions: ["pcod"],
      dietType: "veg",
      wellnessGoals: ["hormone_balance"],
    }).recommendedPlan,
    "Hormone Balance Plan",
  );

  assert.equal(
    computeRuleBasedPlan({
      healthConditions: ["gut"],
      dietType: "veg",
      wellnessGoals: ["gut_reset"],
    }).recommendedPlan,
    "Gut Health Plan",
  );

  assert.equal(
    computeRuleBasedPlan({
      healthConditions: ["fatty_liver"],
      dietType: "veg",
      wellnessGoals: ["disease_reversal"],
    }).recommendedPlan,
    "Therapeutic Nutrition Plan",
  );

  assert.equal(
    computeRuleBasedPlan({
      healthConditions: ["general"],
      dietType: "non_veg",
      wellnessGoals: ["muscle_tone"],
    }).recommendedPlan,
    "Muscle Gain Plan",
  );

  assert.equal(
    computeRuleBasedPlan({
      healthConditions: ["weight", "pcod", "thyroid"],
      dietType: "veg",
      wellnessGoals: ["fat_loss", "hormone_balance", "restorative_sleep"],
    }).recommendedPlan,
    "Complete Wellness Plan",
  );
});
