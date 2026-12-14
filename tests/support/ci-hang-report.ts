// A Vitest worker whose event loop is blocked never reaches its own test
// timeout. When scripts/ci-test-step.sh arms a deadline it sets this directory;
// at the deadline it sends SIGUSR2, and the worker answers with a Node
// diagnostic report naming the JavaScript stack it is stuck in.
const directory = process.env.MITZO_CI_NODE_REPORT_DIR;
if (directory) {
  process.report.directory = directory;
  process.report.signal = 'SIGUSR2';
  process.report.reportOnSignal = true;
}
