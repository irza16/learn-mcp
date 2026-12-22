export function signInPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sign in to Stockroom</title>
</head>
<body>
  <main>
    <h1>Sign in to Stockroom</h1>
    <p>Sign in or create an account to connect your company.</p>
    <label>Name <input id="name" name="name" autocomplete="name" hidden></label>
    <label>Email <input id="email" name="email" type="email" autocomplete="email" required></label>
    <label>Password <input id="password" name="password" type="password" autocomplete="current-password" required></label>
    <p id="error" role="alert"></p>
    <button id="sign-in" type="button">Sign in</button>
    <button id="create-account" type="button">Create account</button>
  </main>
  <script>
    const nameField = document.getElementById("name");
    const emailField = document.getElementById("email");
    const passwordField = document.getElementById("password");
    const errorField = document.getElementById("error");
    const oauthQuery = location.search.slice(1);

    async function submit(action) {
      errorField.textContent = "";
      nameField.hidden = action !== "create";
      nameField.required = action === "create";

      if (!emailField.reportValidity() || !passwordField.reportValidity() ||
          (action === "create" && !nameField.reportValidity())) return;

      const path = action === "create" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
      const body = {
        email: emailField.value,
        password: passwordField.value,
        ...(action === "create" ? { name: nameField.value } : {}),
        ...(action === "sign-in" && oauthQuery ? { oauth_query: oauthQuery } : {})
      };

      try {
        const response = await fetch(path, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        });
        const result = await response.json();
        if (!response.ok) throw new Error("Authentication failed.");

        if (action === "create" && oauthQuery) {
          const continuation = await fetch("/api/auth/oauth2/continue", {
            method: "POST",
            credentials: "include",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ created: true, oauth_query: oauthQuery })
          });
          const next = await continuation.json();
          if (!continuation.ok) throw new Error("Authentication failed.");
          await continueToPostLogin(next.url);
          return;
        }

        if (action === "sign-in" && oauthQuery && result.url) {
          await continueToPostLogin(result.url);
          return;
        }

        errorField.textContent = action === "create"
          ? "Account created. You are signed in."
          : "You are signed in.";
      } catch {
        errorField.textContent = "The request failed. Check your details and retry.";
      }
    }

    async function continueToPostLogin(value) {
      const target = new URL(value, location.origin);
      if (target.origin !== location.origin || target.pathname !== "/post-login") {
        throw new Error("The authorization server returned an unexpected continuation URL.");
      }
      location.assign(target.pathname + target.search);
    }

    document.getElementById("sign-in").addEventListener("click", () => submit("sign-in"));
    document.getElementById("create-account").addEventListener("click", () => submit("create"));
  </script>
</body>
</html>`;
}

export function consentPage(clientName: string, redirectHost: string, scopes: string[]) {
  const escapeHtml = (value: string) =>
    value.replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[character] ?? character);

  const scopeList = scopes.map((scope) => `<li>${escapeHtml(scope)}</li>`).join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize Stockroom</title>
</head>
<body>
  <main>
    <h1>Authorize Stockroom</h1>
    <p><strong>${escapeHtml(clientName)}</strong> is requesting access.</p>
    <p>Redirect destination: <code>${escapeHtml(redirectHost)}</code></p>
    <p>Requested access:</p>
    <ul>${scopeList}</ul>
    <p id="error" role="alert"></p>
    <button id="allow" type="button">Allow</button>
    <button id="deny" type="button">Deny</button>
  </main>
  <script>
    const oauthQuery = location.search.slice(1);
    const errorField = document.getElementById("error");

    async function decide(accept) {
      errorField.textContent = "";
      try {
        const response = await fetch("/api/auth/oauth2/consent", {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accept, oauth_query: oauthQuery })
        });
        const result = await response.json();
        if (!response.ok) throw new Error("The request failed.");
        if (typeof result.url !== "string") throw new Error("The authorization server returned no continuation URL.");
        location.assign(result.url);
      } catch {
        errorField.textContent = "The request failed. Retry your choice.";
      }
    }

    document.getElementById("allow").addEventListener("click", () => decide(true));
    document.getElementById("deny").addEventListener("click", () => decide(false));
  </script>
</body>
</html>`;
}

export function invitationPage(options: {
  invitationId: string;
  companyName: string;
  role: string;
  invitedEmail: string;
  signedInEmail: string | null;
  emailVerified: boolean;
  status: string;
  expired: boolean;
}) {
  const escapeHtml = (value: string) =>
    value.replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[character] ?? character);

  const canAccept =
    options.status === "pending" &&
    !options.expired &&
    options.signedInEmail !== null &&
    options.emailVerified &&
    options.signedInEmail.toLowerCase() === options.invitedEmail.toLowerCase();

  let notice = "";
  if (options.status !== "pending") {
    notice = `<p>This invitation has already been ${escapeHtml(options.status)}.</p>`;
  } else if (options.expired) {
    notice = "<p>This invitation has expired.</p>";
  } else if (options.signedInEmail === null) {
    notice = `<p>Sign in with <strong>${escapeHtml(options.invitedEmail)}</strong> on <a href="/sign-in">/sign-in</a>, then return to this page to accept.</p>`;
  } else if (!options.emailVerified) {
    notice = "<p>Your email address must be verified before you can accept this invitation.</p>";
  } else if (options.signedInEmail.toLowerCase() !== options.invitedEmail.toLowerCase()) {
    notice = `<p>This invitation is for <strong>${escapeHtml(options.invitedEmail)}</strong>, but you are signed in as <strong>${escapeHtml(options.signedInEmail)}</strong>.</p>`;
  }

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Company Invitation — Stockroom</title>
</head>
<body>
  <main>
    <h1>Join ${escapeHtml(options.companyName)}</h1>
    <p>Role: <strong>${escapeHtml(options.role)}</strong></p>
    <p>Invited email: <code>${escapeHtml(options.invitedEmail)}</code></p>
    ${notice}
    ${canAccept ? `<form method="post" action="/invitations/${encodeURIComponent(options.invitationId)}"><button type="submit">Accept invitation</button></form>` : ""}
  </main>
</body>
</html>`;
}

export function companyPickerPage(options: {
  oauthQuery: string;
  companies: { id: string; name: string; role: string }[];
}) {
  const escapeHtml = (value: string) =>
    value.replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[character] ?? character);

  const items = options.companies
    .map(
      (company, index) => `<li>
      <label>
        <input type="radio" name="organizationId" value="${escapeHtml(company.id)}"${index === 0 ? " checked" : ""} required>
        <strong>${escapeHtml(company.name)}</strong> (${escapeHtml(company.role)})
      </label>
    </li>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Choose a company — Stockroom</title>
</head>
<body>
  <main>
    <h1>Choose a company</h1>
    <p>Pick the company this connection will speak for. To work in another company later, reconnect and choose it here.</p>
    <form method="post" action="/post-login?${escapeHtml(options.oauthQuery)}">
      <ul>
        ${items}
      </ul>
      <button type="submit">Continue</button>
    </form>
  </main>
</body>
</html>`;
}
