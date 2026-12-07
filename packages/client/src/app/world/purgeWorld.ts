// A world that is gone for good takes the drafts of it along; one in the trash may come back.
// The trash entry the author saw (`deletedAt`) travels with the purge, so a world that was
// restored and deleted again in the meantime is not removed by an outdated click.
// The whole hand-over lives here, so the app only passes the returned function on and the
// test covers every step of it.
export function purgeWorldWith<T>(
  purge: (id: string, deletedAt?: string) => Promise<T>,
  forgetDrafts: (id: string) => void,
): (id: string, deletedAt?: string) => Promise<T> {
  return async (id, deletedAt) => {
    const purged = await purge(id, deletedAt);
    forgetDrafts(id);
    return purged;
  };
}
