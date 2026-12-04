---
name: incident-response
description: Use when a production outage, degraded service, data-integrity concern, security or privacy event, vendor failure, or other coordinated incident needs to be declared, updated, resolved, reviewed, or linked to GitHub through incident.io.
---

# Incident Response

`docs/incident-response.md` owns severity, declaration paths, status updates and
closeout; read it before acting. If health data, consent, tracking, exposed
credentials or unauthorized processing may be involved, also read
`docs/health-data-incident-runbook.md` and
`agent-docs/compliance/ftc-hbnr-incident-plan.md`.

- incident.io is the only live record; no parallel GitHub issue or document.
- Declare suspected security, privacy, consent and health-data incidents
  internally at once; public wording needs the incident lead and legal/privacy
  review. Never delay containment to perfect titles or copy.
- Never paste secrets, credentials, private keys, full logs, member identities,
  message content or health payloads into incident.io, Slack, GitHub or status.
- Resolve only on verified recovery of member impact.
- Without incident.io or Slack access, never claim it was declared. Return the
  ready `/inc <symptom>` command, severity, components, initial summary and
  declaration URL so a responder can declare without re-triaging.
