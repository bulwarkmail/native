/**
 * Paths for the entries of one zip, each unique: one that is taken gets a
 * number ("report (1).pdf"). Windows and macOS take "Report.pdf" and
 * "report.pdf" for the same file, so upper and lower case count as equal.
 */
export function createUniqueZipPath(): (path: string) => string {
  const used = new Set<string>();
  return (path) => {
    const slash = path.lastIndexOf('/') + 1;
    const dot = path.lastIndexOf('.');
    const cut = dot > slash ? dot : path.length;
    let next = path;
    for (let n = 1; used.has(next.toLowerCase()); n++) next = `${path.slice(0, cut)} (${n})${path.slice(cut)}`;
    used.add(next.toLowerCase());
    return next;
  };
}
