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
        if (!response.ok) throw new Error(result.message || "Sign-in failed.");

        if (action === "create" && oauthQuery) {
          const continuation = await fetch("/api/auth/oauth2/continue", {
            method: "POST",
            credentials: "include",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ created: true, oauth_query: oauthQuery })
          });
          const next = await continuation.json();
          if (!continuation.ok) throw new Error(next.message || "Could not continue sign-up.");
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
      } catch (error) {
        errorField.textContent = error instanceof Error ? error.message : "The request failed.";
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
        if (!response.ok) throw new Error(result.message || "Could not save your choice.");
        if (typeof result.url !== "string") throw new Error("The authorization server returned no continuation URL.");
        location.assign(result.url);
      } catch (error) {
        errorField.textContent = error instanceof Error ? error.message : "The request failed.";
      }
    }

    document.getElementById("allow").addEventListener("click", () => decide(true));
    document.getElementById("deny").addEventListener("click", () => decide(false));
  </script>
</body>
</html>`;
}
