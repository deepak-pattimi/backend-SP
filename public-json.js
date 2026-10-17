function publicJson(key, value) {
  return key === 'password' ? undefined : value;
}
module.exports = { publicJson };
