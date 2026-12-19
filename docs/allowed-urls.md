# Allowed URLs

After owner setup, sign in from a working Roost address and open **Settings → Access → Allowed URLs**. Add the exact URL used to open Roost through your private proxy, for example `https://roost.example.com:8080`. Include the scheme and non-default port; omit paths, queries and fragments. The change takes effect immediately and is saved in the same SQLite database as the household.

Roost still listens on IPv4 loopback. Configure your private proxy separately and preserve the browser's `Host` and `Origin`. Adding a URL does not create a network listener, make the proxy public, or remove the need to sign in.

A Windows service installation lists its local URL and any `origins` from `settings.json` as read-only. A Docker or command-line deployment lists `ROOST_URL` entries when set, or the default loopback addresses otherwise. These fixed entries take precedence over saved URLs for the same host and port; you can still remove an overridden saved URL. To remove an active URL added through Settings, use a different allowed URL first. First-run setup rules are unchanged.

The owner-only `/api/v1/settings/allowed-urls` route returns `{fixed_urls, managed_urls}`. `GET` reads the current list; `POST` adds and `DELETE` removes a saved origin using a JSON body such as `{"url":"https://roost.example.com:8080"}`. Both writes require the exact current `Origin` and return the resulting list. Browser cookie writes also require the session binding used by other authenticated browser requests.

Run the browser checks with `npm run build` followed by `node --test scripts/test-web-ui.mjs`. The HTTPS fixture uses `openssl` on `PATH` for a disposable certificate. Set `ROOST_TEST_BROWSER` to Brave or another Chromium executable if needed.
