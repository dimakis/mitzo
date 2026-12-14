// A Vitest worker whose event loop is idle but stuck never reaches its own test
// timeout. When scripts/ci-test-step.sh arms a deadline it sets this directory;
// at the deadline it sends SIGUSR2 to processes that handle it, and the worker
// answers with a Node diagnostic report of its JavaScript stack and handles.
// Reports are uploaded as artifacts, so they carry no environment or network data.
const directory = process.env.MITZO_CI_NODE_REPORT_DIR;
if (directory) {
  const report = process.report as typeof process.report & { excludeNetwork: boolean };
  report.excludeEnv = true;
  report.excludeNetwork = true;
  report.directory = directory;
  report.signal = 'SIGUSR2';
  report.reportOnSignal = true;
}
