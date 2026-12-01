/** Painted before the app modules load, so startup never shows a blank WebView. */
export function BootStatus() {
  return (
    <div className="auth-status" role="status">
      Opening Mitzo…
    </div>
  );
}

export function BootFailure() {
  return (
    <div className="auth-status" role="alert">
      <p>Mitzo could not start.</p>
      <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
        Reload
      </button>
    </div>
  );
}
