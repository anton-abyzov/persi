# Account deletion URL

Play asks for a web page where a person can ask for their account and its data to be deleted without installing the app. It goes in Play Console > App content > Data safety > Delete account URL.

Only a Persi account has data the developer holds. Pairing a phone with a machine directly creates no account: everything stays on the person's own machines.

In the app: Settings > Account > Delete account (`DELETE /v1/client/account` on the relay). The relay unlinks the account's machines, deletes their tunnels, phones, push registrations and stored thread activity (project and thread titles), then deletes the account. It keeps the deleted account's ID and the time the deletion started, so a late request cannot bring the data back.

No web page exists yet. The owner publishes one on spec-weave.com, or a section of https://spec-weave.com/privacy with an anchor, that:

- names the app as on the listing, Persi;
- lets a person ask for deletion without the app (a form, a link or a support email);
- says what is deleted (above) and what is kept, if anything, and for how long.

Enter that URL in the Data safety form once it is live.
