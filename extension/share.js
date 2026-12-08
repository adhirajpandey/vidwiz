// Copy share link: the popup's moment menu action.
import { ApiError, createShare, markShared, webUrl } from "./api.js";

export const SHARE_ERRORS = {
  unresolved: "This moment is past the end of the video.",
  failed: "The link was not created.",
  notCopied: "The link could not be copied.",
};

/**
 * Copies the moment's public link. Call it straight from the click: the
 * clipboard write starts before the request, with the link as a promise, so it
 * keeps the click's user activation while the share is created. The share is
 * marked as shared only after the write succeeds; a failure to mark is ignored.
 * A 401 is rethrown as is, so the caller can show the login view.
 */
export async function copyShareLink(momentId, clipboard = navigator.clipboard) {
  const created = createShare(momentId);
  const link = created.then((share) => new Blob([webUrl(`/s/${share.token}`)], { type: "text/plain" }));
  // The write reports a failed request too; this only stops a second report.
  link.catch(() => {});
  try {
    await clipboard.write([new ClipboardItem({ "text/plain": link })]);
  } catch (error) {
    // The link was made but the clipboard refused it, or the request failed.
    throw await link.then(() => new ApiError(0, SHARE_ERRORS.notCopied), shareError);
  }
  const share = await created;
  markShared(share.token).catch(() => {});
  return share;
}

function shareError(error) {
  if (error instanceof ApiError && error.status === 401) return error;
  const unresolved = error instanceof ApiError && error.status === 409 && error.code === "MOMENT_UNRESOLVED";
  return new ApiError(error?.status ?? 0, unresolved ? SHARE_ERRORS.unresolved : SHARE_ERRORS.failed, error?.code ?? null);
}
