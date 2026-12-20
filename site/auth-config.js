/* Firebase Authentication, for signing in to trade books.
 *
 * Both values are public by design: Firebase's web API key identifies the
 * project, it does not grant access to anything, and the Worker checks every
 * token against FIREBASE_PROJECT_ID on its side. Leave them empty and the
 * site works exactly as before, with the marketplace hidden.
 *
 * From the Firebase console → Project settings → General → Your apps → Web.
 */
window.JIMBOCHO_AUTH = {
  apiKey: 'AIzaSyDEfefTNXyldS0hcigcPe__9zJRY_COnJo',
  projectId: 'justbooks-store',
};
