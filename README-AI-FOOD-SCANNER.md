# ChatHeal AI Food Scanner integration

## Configuration
Add these values to the backend `.env` file (never to a `NEXT_PUBLIC_*` variable):

```env
OPENAI_API_KEY=your_server_side_api_key
OPENAI_VISION_MODEL=gpt-4.1-mini
```

No additional npm dependency is required; this implementation uses Node's built-in `fetch` and the existing Express + Zod backend.

## Endpoint
`POST /api/diet/food-scan`

- Requires the existing ChatHeal client session cookie.
- Requires `X-Portal: client`.
- JSON body: `{ "image": "data:image/jpeg;base64,..." }`
- Returns the estimated food name, portion grams, calories, protein, carbs, fat, fiber, confidence and assumptions.

## User interface
The existing User Diet page already supports extra food entries, photos, quantity, and macro fields. The new **Analyze photo with AI** action appears after an extra-food photo is uploaded. AI results populate those existing fields for user review. The existing `/api/diet/report` save and report workflow remains unchanged.

## Accuracy and review
Photo-based nutrition is an estimate. A photo cannot reliably determine exact grams, recipe, hidden oil, sugar or ingredients. Users should review and correct values before submitting the diet report.
