/** The two functions of the web version: the prompt box, and the data that is free for everyone. */
const { onRequest } = require('firebase-functions/v2/https');
require('firebase-admin').initializeApp();

const site = require('./wikiware/site');
exports.godseyeBox = onRequest(site.options, site.handler);

let data;
exports.godseyeData = onRequest(
  {
    memory: '512MiB',
    timeoutSeconds: 60,
    maxInstances: 3,
    concurrency: 80,
    invoker: 'public',
  },
  async (req, res) => {
    data ??= import('./data.mjs');
    (await data).answer(req, res);
  },
);
