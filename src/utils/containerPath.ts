/**
 * iOS moves an app's files to a new container on an update or a restore: the
 * same file, under another `/Containers/Data/Application/<UUID>/`. A path
 * saved before that names a folder that no longer exists, so a stored path is
 * read as one inside the container the app has now.
 */
const CONTAINER = /^(?:file:\/\/)?(?:\/private)?\/.*?\/Containers\/Data\/Application\/[0-9A-F-]{36}\//i;

/** `uri` inside the container `currentUri` (any path of the app's now) is in; anything else is returned as it is. */
export const inCurrentContainer = (uri: string, currentUri: string | null | undefined): string => {
    const saved = CONTAINER.exec(uri);
    const now = currentUri ? CONTAINER.exec(currentUri) : null;
    if (!saved || !now) return uri;
    const uuid = (prefix: string) => prefix.slice(-37, -1).toUpperCase();
    return uuid(saved[0]) === uuid(now[0]) ? uri : `${now[0]}${uri.slice(saved[0].length)}`;
};
