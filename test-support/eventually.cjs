// Retries a check until it passes or the time runs out. Use it for checks made
// straight after a click or key press: Angular coalesces change detection, so
// the page can update on the next frame rather than before the action returns.
async function eventually(check, timeout = 3000) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > end) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

module.exports = { eventually };
