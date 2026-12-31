/**
 * `fstat` as a Windows folder mounted in WSL2 (9p) answers it for an open FIFO
 * whose name is gone (#3140). A stand-in for that one answer on a filesystem
 * that does better; it is not evidence about any mount. CommonJS, so that a
 * preload can replace `node:fs`'s own function before anything imports it.
 */
const { fstatSync } = require("node:fs");

/**
 * @param {number} fd
 * @param {import("node:fs").StatOptions} [options]
 */
module.exports.fstatWithoutUnlinkedFifos = (fd, options) => {
  const info = fstatSync(fd, options);
  if (info.isFIFO() && Number(info.nlink) === 0)
    throw Object.assign(new Error("ENOENT: no such file or directory, fstat"), {
      code: "ENOENT",
      syscall: "fstat",
      fd,
    });
  return info;
};
