/** Error with the backend's envelope fields; status 0 means the API could not be reached at all.
 *  Lives in its own module so the HTTP client and the in-browser backend (src/local) can both throw it. */
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message)
    this.name = 'ApiError'
  }
}
