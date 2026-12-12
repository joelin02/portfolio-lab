// Background worker for the allocation optimizer: scores one slice of the
// allocation grid so the page stays responsive and the slices run on every
// core in parallel. The math lives in optimizer-core.js.
importScripts('optimizer-core.js');

self.onmessage = (e) => {
  const { data, step, allocs, from, to } = e.data;
  // Either a slice of the 1% grid, or an explicit list of mixes (the fine
  // search around the best ones).
  const grid = allocs || self.OptimizerCore.allocationGrid(step);
  let lastPost = 0;
  const result = self.OptimizerCore.scoreAllocations(data, grid, from, to, (done) => {
    const now = Date.now();
    if (now - lastPost > 100) {
      lastPost = now;
      self.postMessage({ type: 'progress', done });
    }
  });
  self.postMessage({ type: 'done', from, ...result }, [result.swr.buffer, result.worst.buffer, result.survived.buffer, result.ends.buffer]);
};
