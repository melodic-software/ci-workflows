import { executeBatchToolFromSerialized } from "./tool-execution.mjs";

process.once("message", (message) => {
  try {
    const result = executeBatchToolFromSerialized(message);
    process.send({ ok: true, result }, () => {
      process.disconnect();
    });
  } catch (error) {
    process.send(
      {
        ok: false,
        errorMessage: error instanceof Error ? error.message : String(error),
      },
      () => {
        process.disconnect();
      },
    );
  }
});
