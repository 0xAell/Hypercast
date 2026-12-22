// Shared by the optional module, the browser feed and the offline experiment.
// A remove may arrive first on a reverse page. Keep its ID as a tombstone.
// At equal IDs removal wins, including an add displaced by a merge.
export function acceptsCast(
  previousId: bigint | undefined,
  previouslyDeleted: boolean,
  incomingId: bigint,
  deleting: boolean
): boolean {
  return (
    previousId === undefined ||
    incomingId > previousId ||
    (incomingId === previousId && deleting && !previouslyDeleted)
  );
}
