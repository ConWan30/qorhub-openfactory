# QorHub Factory open specification

Versioned formats for receipts, capabilities, intent, policy, gate
decisions, and Agent Passport v0 statements, stamps, and reputation.

- Normative text: [SPEC.md](./SPEC.md)
- JSON Schemas: [schemas/](./schemas/)
- Test vectors: [vectors/](./vectors/)

Validate the vectors with the repository test suite:

```bash
npm test
```

Other agent tools can produce these records. QorHub verifies them with
`qorhub-gate`. The dashboard only displays gate output.
