export function collectSink() {
  const records = [];
  return {
    records,
    sink(record) {
      records.push(record);
    },
  };
}

export function baseBindings(requestId = "req_logger_test_01") {
  return {
    service: "poros-logger-test",
    version: "0.5.6",
    environment: "local",
    requestId,
  };
}

export const TEST_FIELD_KEYS = [
  "durationMs",
  "status",
  "provider",
  "searchStatus",
  "errorCode",
];
