export function errorHandler(err, req, res, next) {
  if (err.name === "ZodError")
    return res
      .status(400)
      .json({
        error: err.issues
          .map((i) => i.path.join(".") + ": " + i.message)
          .join("; "),
      });
  if (String(err.message).includes("UNIQUE constraint"))
    return res
      .status(409)
      .json({
        error: "This record already exists or the slot was just booked.",
      });
  if (!err.status) console.error(err);
  res
    .status(err.status || 500)
    .json({
      error: err.status ? err.message : "An unexpected error occurred.",
    });
}
