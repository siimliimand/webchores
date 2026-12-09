/**
 * Post-deletion confirmation page (task 2.2 of add-account-data-rights):
 * PUBLIC — the account no longer has a session, so the session gate must not
 * wrap it. Reached straight from Settings after the deletion request was
 * accepted; it says what stays where.
 */

export function AccountDeletedPage() {
  return (
    <main className="page">
      <h1>Your account was deleted</h1>
      <p className="muted">
        Your workflows and run history on this computer stay where they are, and a paired extension keeps
        running them in local-only mode. The server no longer holds any of your data.
      </p>
    </main>
  )
}
