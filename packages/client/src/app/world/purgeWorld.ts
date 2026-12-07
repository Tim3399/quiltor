// A world that is gone for good takes the drafts of it along; one in the trash may come back.
// The trash entry the author saw (`deletedAt`) travels with the purge, so a world that was
// restored and deleted again in the meantime is not removed by an outdated click.
export async function purgeWorldAndDrafts<T>(
  purge: (id: string, deletedAt?: string) => Promise<T>,
  forgetDrafts: (id: string) => void,
  id: string,
  deletedAt?: string,
): Promise<T> {
  const purged = await purge(id, deletedAt);
  forgetDrafts(id);
  return purged;
}
