import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeAssessmentConditionals } from "../src/diet/assessment-conditionals.js";

test("fallAsleepDuration is kept only when fallAsleepImmediately is No", () => {
  const whenNo = sanitizeAssessmentConditionals({
    fallAsleepImmediately: "No",
    fallAsleepDuration: "30 mins",
  });
  assert.equal(whenNo.fallAsleepDuration, "30 mins");

  const whenYes = sanitizeAssessmentConditionals({
    fallAsleepImmediately: "Yes",
    fallAsleepDuration: "30 mins",
  });
  assert.equal(whenYes.fallAsleepDuration, "");

  const whenEmpty = sanitizeAssessmentConditionals({
    fallAsleepImmediately: "",
    fallAsleepDuration: "30 mins",
  });
  assert.equal(whenEmpty.fallAsleepDuration, "");
});

test("Yes-gated details clear automatically when switched to No or unset", () => {
  const sanitized = sanitizeAssessmentConditionals({
    takingMedicines: "No",
    medicinesDetails: "Metformin",
    surgeries: "Yes",
    surgeriesDetails: "Appendectomy 2018",
    jointOrBodyPain: "",
    painDetails: "Knee",
    meditation: "No",
    meditationFrequency: "Daily",
    foodAllergies: "No",
    allergiesDetails: "Peanuts",
    consumePlantProtein: "No",
    plantProteinDetails: "Soy",
    drinkTea: "No",
    teaCups: "2 cups",
    drinkCoffee: "Yes",
    coffeeCups: "1 cup",
    addSugar: "No",
    sugarAmount: "1 tsp",
    snacksBetweenMeals: "No",
    snackTime: "4 PM",
    difficultyFixedTiming: "No",
    difficultyTimingDetails: "Night shifts",
  });

  assert.equal(sanitized.medicinesDetails, "");
  assert.equal(sanitized.surgeriesDetails, "Appendectomy 2018");
  assert.equal(sanitized.painDetails, "");
  assert.equal(sanitized.meditationFrequency, "");
  assert.equal(sanitized.allergiesDetails, "");
  assert.equal(sanitized.plantProteinDetails, "");
  assert.equal(sanitized.teaCups, "");
  assert.equal(sanitized.coffeeCups, "1 cup");
  assert.equal(sanitized.sugarAmount, "");
  assert.equal(sanitized.snackTime, "");
  assert.equal(sanitized.difficultyTimingDetails, "");
});

test("exercise and diet conditionals enforce nested parent rules cleanly", () => {
  const noExercise = sanitizeAssessmentConditionals({
    exercise: "No",
    gym: "Yes",
    gymDays: "4 days",
    walking: "Yes",
    walkingDuration: "30 mins",
    otherSports: "Cricket",
    dietType: "Vegetarian",
    veganDuration: "2 years",
    nonVegFoods: ["Chicken", "Other"],
    nonVegOtherDetails: "Prawns",
    avoidNonVegSpecificDays: "Yes",
    avoidNonVegDays: ["Tuesday"],
  });

  assert.equal(noExercise.gym, "");
  assert.equal(noExercise.gymDays, "");
  assert.equal(noExercise.walking, "");
  assert.equal(noExercise.walkingDuration, "");
  assert.equal(noExercise.otherSports, "");
  assert.equal(noExercise.veganDuration, "");
  assert.deepEqual(noExercise.nonVegFoods, []);
  assert.equal(noExercise.nonVegOtherDetails, "");
  assert.equal(noExercise.avoidNonVegSpecificDays, "");
  assert.deepEqual(noExercise.avoidNonVegDays, []);

  const nonVeg = sanitizeAssessmentConditionals({
    exercise: "Yes",
    gym: "Yes",
    gymDays: "5 days",
    walking: "No",
    walkingDuration: "20 mins",
    dietType: "non_veg",
    nonVegFoods: ["Chicken", "Other"],
    nonVegOtherDetails: "Crab",
    avoidNonVegSpecificDays: "Yes",
    avoidNonVegDays: ["Friday"],
  });

  assert.equal(nonVeg.gymDays, "5 days");
  assert.equal(nonVeg.walkingDuration, "");
  assert.equal(nonVeg.dietType, "Non-Vegetarian");
  assert.equal(nonVeg.nonVegOtherDetails, "Crab");
  assert.deepEqual(nonVeg.avoidNonVegDays, ["Friday"]);
});
