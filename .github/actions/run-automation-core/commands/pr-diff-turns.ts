/**
 * Scales per-partition `max_turns` for large PR diff partitions without lowering
 * the configured per-stage floor.
 */

const PARTITION_TURNS_BASE = 35;
const PARTITION_TURNS_MIN_FILES_FOR_BONUS = 5;
const PARTITION_TURNS_BYTES_STEP = 30_000;
const PARTITION_TURNS_PER_BYTE_STEP = 5;
const PARTITION_TURNS_MAX = 80;

export function computePartitionMaxTurns(
  partition: { readonly fileCount: number; readonly byteLength: number },
  stageFloor: number,
): string | undefined {
  const fileBonus = Math.max(
    0,
    partition.fileCount - PARTITION_TURNS_MIN_FILES_FOR_BONUS,
  );
  const byteBonus =
    Math.floor(Math.max(0, partition.byteLength) / PARTITION_TURNS_BYTES_STEP) *
    PARTITION_TURNS_PER_BYTE_STEP;
  const scaled = Math.min(
    PARTITION_TURNS_MAX,
    PARTITION_TURNS_BASE + fileBonus + byteBonus,
  );
  return scaled > stageFloor ? String(scaled) : undefined;
}
