import { fetchDriveByteRange, type DriveStreamSource } from './driveRange';

const STUDIO_ORIGIN = 'https://theaverbatimstudio.lovable.app';
const PROTOCOL = 'aetheris-verbatim-drive-v1';
const CHUNK_LIMIT = 6 * 1024 * 1024;
export const STUDIO_MAX_BYTES = 5 * 1024 ** 3;

export function isStudioMedia(name: string, mime: string, size: number) {
  return Number.isSafeInteger(size) && size > 0 && size <= STUDIO_MAX_BYTES &&
    (/^(audio|video)\//i.test(mime) || /\.(mp4|mov|mkv|webm|mp3|wav|m4a|aac|ogg|flac|opus|aiff|aif|oga)$/i.test(name));
}

/** Keep the Google bearer token in this tab. Only selected bytes cross the
 * dedicated message port, never credentials or a reusable Drive URL. */
export function sendDriveToVerbatim(source: DriveStreamSource, onStatus: (message: string) => void): () => void {
  if (!isStudioMedia(source.fileName, source.mimeType, source.fileSize)) throw new Error('Studio imports require an audio or video file up to 5 GB.');
  const nonce = crypto.randomUUID();
  const url = new URL(STUDIO_ORIGIN);
  url.hash = new URLSearchParams({ verbatimDrive: nonce, senderOrigin: location.origin }).toString();
  const popup = window.open(url.toString(), '_blank');
  if (!popup) throw new Error('Allow popups to send this recording to Verbatim Studio.');
  let port: MessagePort | undefined;
  let closed = false;
  let busy = false;
  const controller = new AbortController();
  const cleanup = () => {
    if (closed) return;
    closed = true;
    controller.abort();
    port?.close();
    window.removeEventListener('message', onConnect);
    clearInterval(watch);
    clearTimeout(expiry);
  };
  function onConnect(event: MessageEvent) {
    if (closed || port || event.origin !== STUDIO_ORIGIN || event.source !== popup ||
        event.data?.protocol !== PROTOCOL || event.data?.nonce !== nonce || event.data?.kind !== 'connect' || event.ports.length !== 1) return;
    port = event.ports[0];
    port.onmessage = async ({ data }) => {
      if (closed || data?.protocol !== PROTOCOL || data.nonce !== nonce) return;
      if (data.kind === 'done' || data.kind === 'cancel') {
        onStatus(data.kind === 'done' ? 'Recording saved in Verbatim Studio.' : 'Studio import cancelled.'); cleanup(); return;
      }
      if (data.kind !== 'range' || typeof data.id !== 'string') return;
      const { start, end, id } = data;
      if (busy || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start ||
          end > source.fileSize || end - start > CHUNK_LIMIT) {
        port?.postMessage({ protocol: PROTOCOL, nonce, kind: 'error', id, message: 'Invalid or overlapping chunk request.' }); return;
      }
      busy = true;
      try {
        const bytes = await fetchDriveByteRange(source, start, end, controller.signal);
        port?.postMessage({ protocol: PROTOCOL, nonce, kind: 'chunk', id, start, end, bytes }, [bytes]);
        onStatus('Sending to Verbatim Studio: ' + Math.floor(end / source.fileSize * 100) + '%');
      } catch (error) {
        port?.postMessage({ protocol: PROTOCOL, nonce, kind: 'error', id, message: error instanceof Error ? error.message : 'Drive read failed.' });
      } finally { busy = false; }
    };
    port.start();
    port.postMessage({ protocol: PROTOCOL, nonce, kind: 'offer', name: source.fileName, size: source.fileSize,
      mime: source.mimeType, modified: source.lastModified, sourceId: source.fileId });
    onStatus('Connected. Confirm the import in Verbatim Studio.');
  }
  window.addEventListener('message', onConnect);
  const watch = setInterval(() => {
    if (popup.closed) { onStatus('Studio window closed. Reopen the transfer to resume.'); cleanup(); }
  }, 2000);
  const expiry = setTimeout(() => { onStatus('Drive transfer session expired. Reconnect to resume.'); cleanup(); }, 60 * 60 * 1000);
  onStatus('Verbatim Studio opened. Sign in there if needed, then confirm the import. Keep this tab open.');
  return cleanup;
}
