export function attachDrain(server, hosted) {
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    function blockTakeover() {
      console.error('C6_TAKEOVER_BLOCKED');
      process.exit(1);
    }
    const deadline = setTimeout(blockTakeover, 25000);
    try {
      await Promise.all([
        new Promise((resolve,reject) => server.close(err => err ? reject(err) : resolve())),
        hosted.drain()
      ]);
      clearTimeout(deadline);
      process.stdout.write('C6_DRAIN_COMPLETE\n', () => process.exit(0));
    } catch { blockTakeover(); }
  }
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
