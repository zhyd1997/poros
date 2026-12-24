# The Jobs API

Checked December 24, 2026.

- [Search jobs](https://thejobsapi.com/docs/jobs) uses GET /v1/jobs with a bearer token. Poros sends a title, one country (US, GB, CA, AU or DE), optional remote status and a limit. Forward next_cursor as cursor even on sparse pages, stopping when the cursor is absent.
- The [US preview](https://thejobsapi.com/docs#us-preview) uses GET /v1/demo/jobs without credentials. It searches 500 shared US jobs refreshed at midnight UTC. The provider requests up to 100 jobs per page and reports sample.matched for filtered queries.
- [Account limits](https://thejobsapi.com/pricing) depend on the plan and countries enabled. Requests and returned jobs count toward account usage. A 429 signals a limit.
- The [terms](https://thejobsapi.com/terms) cover product search and restrict redistribution as a feed or another jobs API. Preserve the original posting link and keep credentials within the account organization. Poros supports direct search only.
- The live check used the keyless preview. Offline tests cover account requests with synthetic responses.
