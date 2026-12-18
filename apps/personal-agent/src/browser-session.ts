// Some Browser Run versions reject missing sessions instead of returning null.
// Keep the local session on network, permission and quota errors.
export async function lookupBrowserSession(
  browser: Pick<BrowserRun, "getSession">,
  id: string,
) {
  try {
    return await browser.getSession(id);
  } catch (error) {
    if (
      error instanceof Error &&
      /^BrowserBindingError: Session not found \(status=(?:404|410)(?:, code=\d+)?\)$/u.test(
        error.message,
      )
    ) {
      return null;
    }
    throw error;
  }
}
