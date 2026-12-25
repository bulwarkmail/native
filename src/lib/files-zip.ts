// The zip Files makes of a selection to share.

import JSZip from 'jszip';
import { getFileNodeDownloadUrl } from '../api/files';
import { jmapClient } from '../api/jmap-client';
import type { FileNode } from '../api/types';
import { secureFetch } from './client-cert';
import { createUniqueZipPath } from './zip-names';

/**
 * The files of `entries` in one zip, each under its `path`, numbered when it
 * is taken (see createUniqueZipPath). `onFile` is
 * called with the number of the file being fetched. Every file comes from the
 * account the zip was started for; with another one opened meanwhile this
 * throws SessionSupersededError.
 */
export async function zipFiles(
  entries: ReadonlyArray<{ node: FileNode; path: string }>,
  onFile: (count: number) => void,
): Promise<Uint8Array> {
  const { login } = jmapClient;
  const zip = new JSZip();
  const uniquePath = createUniqueZipPath();
  let count = 0;
  for (const { node, path } of entries) {
    onFile(++count);
    // The header comes first: it throws once another account is open, whose
    // address the URL would then have.
    const attempt = () => {
      const headers = { Authorization: jmapClient.authHeaderFor(login) };
      return secureFetch(getFileNodeDownloadUrl(node), { headers });
    };
    await jmapClient.ensureFreshToken();
    let res = await attempt();
    if (res.status === 401 && (await jmapClient.forceRefreshToken(login))) res = await attempt();
    if (!res.ok) throw new Error(`${node.name}: ${res.status}`);
    zip.file(uniquePath(path), await res.arrayBuffer());
  }
  return zip.generateAsync({ type: 'uint8array' });
}
