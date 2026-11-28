let mockFactory = null;

export function __setMockCreateClient(factory) {
  mockFactory = factory;
}

export function createClient(url, key, options) {
  if (!mockFactory) {
    throw new Error(
      "supabaseJsStub: llamá __setMockCreateClient(...) antes de invocar la Edge Function.",
    );
  }
  return mockFactory(url, key, options);
}
