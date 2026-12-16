// CloudFront Function (viewer-request, every behaviour): https://www.<domain>/<path>?<query> answers 301 to
// https://<domain>/<path>?<query>. It runs before the cache lookup and its response is never cached, so the two
// hosts cannot be mixed up, and the request never reaches the origin. Only the distribution's own aliases can
// arrive as Host, so dropping the "www." label cannot redirect off-site.
// CloudFront Functions runtime: no modules, no exports. Tests: node --test scripts/test-www-redirect.mjs
function handler(event) {
  var request = event.request;
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : '';
  if (host.indexOf('www.') !== 0) return request;

  // Keys and values arrive as the viewer encoded them, so they are joined back without re-encoding.
  var pairs = [];
  Object.keys(request.querystring).forEach(function (key) {
    var param = request.querystring[key];
    var values = param.multiValue || [param];
    values.forEach(function (v) {
      pairs.push(v.value === '' ? key : key + '=' + v.value);
    });
  });
  var query = pairs.length ? '?' + pairs.join('&') : '';

  return {
    statusCode: 301,
    statusDescription: 'Moved Permanently',
    headers: { location: { value: 'https://' + host.slice(4) + request.uri + query } },
  };
}
