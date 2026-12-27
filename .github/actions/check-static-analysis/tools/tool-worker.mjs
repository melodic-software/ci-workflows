import { executeBatchToolFromSerialized } from "../run.mjs";

process.once("message", (message) => {
  try {
    const result = executeBatchToolFromSerialized(message);
    process.send({ ok: true, result }, () => {
      process.exit(0);
    });
  } catch (error) {
    process.send(
      {
        ok: false,
        errorMessage: error instanceof Error ? error.message : String(error),
      },
      () => {
        process.exit(0);
      },
    );
  }
});
