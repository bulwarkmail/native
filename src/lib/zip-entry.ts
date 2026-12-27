import type JSZip from 'jszip';

/** The entry unpacks to more than was asked for. */
export class ZipEntryTooLargeError extends Error {}

interface ZipStream {
  on(event: 'data', cb: (chunk: Uint8Array) => void): ZipStream;
  on(event: 'error', cb: (err: Error) => void): ZipStream;
  on(event: 'end', cb: () => void): ZipStream;
  pause(): ZipStream;
  resume(): ZipStream;
}

/**
 * Unpack one entry piece by piece into `write`, stopping with
 * {@link ZipEntryTooLargeError} as soon as it passes `maxBytes`. The unpacked
 * bytes are counted: the size the archive states is only its author's word.
 * A `write` that throws stops it too.
 */
export function unpackZipEntry(
  entry: JSZip.JSZipObject,
  maxBytes: number,
  write: (chunk: Uint8Array) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let total = 0;
    let done = false;
    // internalStream is part of jszip's API but missing from its typings.
    const stream = (entry as unknown as { internalStream(type: 'uint8array'): ZipStream }).internalStream('uint8array');
    const stop = (err: unknown) => {
      if (done) return;
      done = true;
      stream.pause();
      reject(err);
    };
    stream
      .on('data', (chunk) => {
        if (done) return;
        total += chunk.byteLength;
        if (total > maxBytes) {
          stop(new ZipEntryTooLargeError(`${entry.name} is larger than ${maxBytes} bytes`));
          return;
        }
        try {
          write(chunk);
        } catch (err) {
          stop(err);
        }
      })
      .on('error', stop)
      .on('end', () => {
        if (done) return;
        done = true;
        resolve();
      })
      .resume();
  });
}
