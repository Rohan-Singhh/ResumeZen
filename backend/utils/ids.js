const mongoose = require('mongoose');

/**
 * Cast a request-derived id to an ObjectId.
 *
 * A filter built from a raw value compares against whatever shape that value
 * has; cast, it can only ever be an id. Throws on anything that is not one.
 *
 * @param {unknown} value
 * @returns {mongoose.Types.ObjectId}
 */
const toObjectId = (value) => new mongoose.Types.ObjectId(String(value));

module.exports = { toObjectId };
