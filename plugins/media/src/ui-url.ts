// Removing an <img> does not cancel Chrome's queued fetch. Keep each URL
// with its own element, even after React clears the ref on unmount.
export function mediaUrl(blob: Blob) {
  const url = URL.createObjectURL(blob);
  let image: HTMLImageElement | null = null;
  return {
    url,
    attach(element: HTMLImageElement | null) {
      if (element) image = element;
    },
    release() {
      const revoke = () => URL.revokeObjectURL(url);
      if (image && !image.complete) void image.decode().then(revoke, revoke);
      else revoke();
    },
  };
}
