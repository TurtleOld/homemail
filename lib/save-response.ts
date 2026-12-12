/**
 * Saving a downloaded response to a file on the user's machine.
 *
 * The body is written as it arrives when the browser can hand out a file
 * directly, so neither a large archive nor a large attachment has to fit in
 * memory before it reaches the disk. Browsers without that API fall back to
 * buffering the body.
 */

/** Minimal shape of the File System Access API this module relies on. */
type FileSystemWritable = {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
};

type SaveFilePicker = (options: { suggestedName: string }) => Promise<{
  createWritable(): Promise<FileSystemWritable>;
}>;

/**
 * Saves a fetched response as a file.
 *
 * Args:
 *   response: Response whose body is the file content.
 *   filename: Name suggested to the user.
 *
 * Raises:
 *   Error: The body could not be read; the caller reports it to the user.
 */
export async function saveResponseBody(response: Response, filename: string): Promise<void> {
  const picker = (window as unknown as { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;

  if (picker && response.body) {
    let writable: FileSystemWritable | null = null;

    try {
      const handle = await picker({ suggestedName: filename });
      writable = await handle.createWritable();
    } catch (error) {
      // A dismissed picker is not a failure; a refused one falls through to
      // buffering the body.
      if ((error as DOMException | undefined)?.name === 'AbortError') return;
    }

    if (writable) {
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await writable.write(value);
        }
        await writable.close();
        return;
      } catch (error) {
        await writable.abort?.().catch(() => {});
        throw error;
      }
    }
  }

  const blob = await response.blob();
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.URL.revokeObjectURL(url);
}
