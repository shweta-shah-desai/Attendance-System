/**
 * react-native under node, for the database test harnesses.
 *
 * src/db/client.ts imports `Platform` to tell the web build's OPFS handling
 * apart from a device. The real package's entry point is Flow-typed source
 * that node cannot parse, so requiring it fails outright - and it would bring
 * a whole UI framework along to answer one question about the platform.
 *
 * `OS: 'android'` puts the harnesses on the native path, which is the one they
 * mean to exercise: node:sqlite is a plain file, with none of the browser's
 * exclusive-handle behaviour the web branch exists to work around.
 */
exports.Platform = {
  OS: 'android',
  select: (spec) => (spec && 'android' in spec ? spec.android : spec && spec.default),
};
