export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.MODEL_CHAT_SERVER_INSTANCE === String(process.pid)) {
    const { getAuth } = await import("./lib/auth");
    const { getStore } = await import("./lib/store");
    const { startFileJobs } = await import("./lib/file-jobs");
    await getAuth();
    startFileJobs(getStore());
    // Voice mode's speech engine loads in the background (about 8 s), so the first spoken turn after a restart doesn't wait for it.
    const { warmInBackground } = await import("./lib/voice/session");
    warmInBackground();
  }
}
