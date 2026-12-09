-- 0057_invitation_mobile.sql
-- An invitation carries the new person's mobile number as well as their e-mail (owner, 2026-12-09: the invitation
-- link can go by text, and the sign-up code goes to the same number). Written by src/services/members.js
-- (createInvitation, resendInvitation) through POST /api/invitations (src/app.js) and shown on the Team screen
-- (public/app.js). When the invitation is accepted the number is copied to the new membership's mobile (0041), so
-- text alerts and text sign-in codes use it. Before that, src/auth/routes.js texts the first sign-in code to it,
-- matched on the person's confirmed e-mail.
--
-- The number is stored as typed (at most 40 characters, like memberships.mobile); the app checks it can be dialled.
-- Invitations that exist today keep an empty number and still work by e-mail.

ALTER TABLE invitations ADD COLUMN mobile text NOT NULL DEFAULT '' CHECK (length(mobile) <= 40);
