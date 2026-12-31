require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const bodyParser = require('body-parser');
var MongoClient = require('mongodb').MongoClient
const compression = require('compression')
const mailgun = require('./config/mailgun');
const { emailRateLimiter, supporterRateLimiter } = require('./middleware/rateLimit');
const logger = require('./middleware/logger'); 

const os = require('os');
const hostname = os.hostname()

var emailAPIKey = process.env.EMAIL_API_KEY;
var emailDomain = "mg.sargonsays.com";

var queueRequestedWords = [];//queue of requested words to add to dictionary

//const  morgan = require('morgan');

// redis-client.js
const redis = require('redis');
//const redis = require('redis-mock');
const redisClient = redis.createClient(process.env.REDIS_URL);
const DURATION_SECONDS_REDIS_DEFAULT = 720000;
const DURATION_SECONDS_SSR_MISS = 3600;

const SITE_ORIGIN = 'https://sargonsays.com';
const DEFAULT_TITLE = 'English Assyrian Dictionary | SargonSays';
const DEFAULT_DESCRIPTION = 'Online English Assyrian Dictionary. Search for any word in English and get Assyrian Sureth audio, script, and phonetic translations in both dialects. How to say words in Assyrian.';

const rawGaId = (process.env.GA_MEASUREMENT_ID || '').trim();
const GA_MEASUREMENT_ID = /^G-[A-Z0-9]+$/i.test(rawGaId) ? rawGaId : '';

function serializeForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sanitizeMetaText(text, maxLen) {
  if (!text) return '';
  var cleaned = String(text)
    .replace(/\[\/?[a-z]+(?:=[^\]]*)?\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!maxLen || cleaned.length <= maxLen) return cleaned;
  var slice = cleaned.slice(0, maxLen - 1);
  var lastSpace = slice.lastIndexOf(' ');
  if (lastSpace > Math.floor(maxLen * 0.6)) {
    slice = slice.slice(0, lastSpace);
  }
  return slice.replace(/[,;:\-\s]+$/, '') + '…';
}

const CLIENT_CONFIG_JSON = serializeForScript({
  REACT_PARSE_APP_ID: process.env.REACT_PARSE_APP_ID || '',
  REACT_PARSE_JS_KEY: process.env.REACT_PARSE_JS_KEY || '',
  REACT_PARSE_SERVER: process.env.REACT_PARSE_SERVER || ''
});

var app = express();
app.disable('x-powered-by');
// Trust the single Caddy reverse proxy hop so req.ip and rate limiting see the real client IP.
app.set('trust proxy', 1);

//compress all responses
app.use(compression())
//app.use(logger.morganInstance); // Morgan HTTP request logger integrated with Winston

var port = process.env.PORT || 3001;
var host = process.env.BIND_IP || 'localhost';

const isProd = process.env.NODE_ENV === 'production';
const distDir = path.join(__dirname, 'dist');
let assetVersion = '';

if (isProd) {
  const bundleJsPath = path.join(distDir, 'bundle.js');
  const bundleCssPath = path.join(distDir, 'bundle.css');
  if (!fs.existsSync(bundleJsPath) || !fs.existsSync(bundleCssPath)) {
    const msg = 'Production assets missing in ' + distDir + ' (expected bundle.js and bundle.css). Run `npm run build` before starting with NODE_ENV=production.';
    console.error(msg);
    logger.error(msg);
    process.exit(1);
  }
  assetVersion = String(Math.floor(fs.statSync(bundleJsPath).mtimeMs));
  // Defense-in-depth: never serve source maps publicly in production.
  app.use('/static', function(req, res, next) {
    if (/\.map$/i.test(req.path)) {
      return res.status(404).end();
    }
    next();
  });
  app.use('/static', express.static(distDir, { maxAge: '7d', index: false }));
} else {
  const webpack = require('webpack');
  const webpackConfig = require('./webpack.config.dev');
  const compiler = webpack(webpackConfig);
  app.use(require('webpack-dev-middleware')(compiler, {
    noInfo: true,
    publicPath: webpackConfig.output.publicPath
  }));
}

// Prevent missing /static/* assets from falling through to the SPA catch-all.
app.use('/static', function(req, res) {
  res.status(404).end();
});

app.use(bodyParser.json());

var connectionString = process.env.DB_CONN_STRING;

//turning this off for production
//app.use(require('webpack-hot-middleware')(compiler));


//app.use(require('prerender-node').set('prerenderToken', 'Oks8UGF2XmKOTxUZQeyz'));

app.set('view engine', 'ejs');

function renderPage(res, opts) {
  const o = opts || {};
  const status = o.status || 200;
  const canonicalUrl = o.canonicalPath ? (SITE_ORIGIN + o.canonicalPath) : '';
  res.set('Cache-Control', 'no-cache');
  res.status(status).render('index', {
    pageTitle: o.pageTitle || DEFAULT_TITLE,
    pageDescription: o.pageDescription || DEFAULT_DESCRIPTION,
    canonicalUrl: canonicalUrl,
    robotsContent: o.robotsContent || '',
    isProd: isProd,
    assetVersion: assetVersion,
    gaMeasurementId: isProd ? GA_MEASUREMENT_ID : '',
    clientConfigJson: CLIENT_CONFIG_JSON
  });
}

const textFileOptions = {
  root: __dirname + '/static/',
  headers: {
    'Content-Type': 'text/plain;charset=UTF-8',
  }
};

const xmlFileOptions = {
  root: __dirname + '/static/',
  headers: {
    'Content-Type': 'application/xml;charset=UTF-8',
  }
};

app.get('/robots.txt', (req, res) => (
  res.status(200).sendFile('robots.txt', textFileOptions)
));

app.get('/ads.txt', (req, res) => (
  res.status(200).sendFile('ads.txt', textFileOptions)
));

app.get('/llms.txt', (req, res) => (
  res.status(200).sendFile('llms.txt', textFileOptions)
));

app.get('/sitemap.xml', (req, res) => (
  res.status(200).sendFile('sitemap.xml', xmlFileOptions)
));

app.get('/sitemap2.xml', (req, res) => (
  res.status(200).sendFile('sitemap2.xml', xmlFileOptions)
));

app.get('/', function(req, res) {
  renderPage(res, {
    pageTitle: DEFAULT_TITLE,
    pageDescription: DEFAULT_DESCRIPTION,
    canonicalPath: '/'
  });
});

//this is just for SEO server side rendering purposes
//doesn't get called on client side search UNLESS the user views page source
function handleWordRoute(req, res) {
  const rawTerm = (req.params.searchTerm || '').trim();
  if (!rawTerm || rawTerm.length > 150) {
    renderPage(res, {
      status: 404,
      pageTitle: 'Word Not Found | SargonSays Dictionary',
      pageDescription: DEFAULT_DESCRIPTION,
      canonicalPath: null,
      robotsContent: 'noindex, follow'
    });
    return;
  }

  const isAscii = /^[a-zA-Z0-9]/.test(rawTerm);
  const normalizedTerm = isAscii ? rawTerm.toLowerCase() : rawTerm;
  const displayTerm = sanitizeMetaText(normalizedTerm, 60);
  const canonicalPath = '/word/' + encodeURIComponent(normalizedTerm);
  const fallbackTitle = 'Assyrian word for ' + displayTerm + ' | SargonSays Dictionary';
  const fallbackDesc = 'Assyrian word for ' + displayTerm + ' in the sargonsays.com English Assyrian Dictionary. Get Assyrian Sureth audio, script, and phonetic translations in both dialects.';

  const db = app.locals.db;
  if (!db) {
    renderPage(res, { pageTitle: fallbackTitle, pageDescription: fallbackDesc, canonicalPath: canonicalPath });
    return;
  }

  const redisKey = 'ssr/word/' + normalizedTerm;

  function renderWordResult(payload) {
    if (!payload.found) {
      renderPage(res, {
        status: 404,
        pageTitle: fallbackTitle,
        pageDescription: fallbackDesc,
        canonicalPath: null,
        robotsContent: 'noindex, follow'
      });
      return;
    }
    renderPage(res, {
      pageTitle: payload.pageTitle,
      pageDescription: payload.pageDescription,
      canonicalPath: canonicalPath
    });
  }

  function queryMongoAndCache() {
    function finishLookup(err, def) {
      if (err) {
        logger.info('error fetching SSR word metadata: ' + err);
        renderPage(res, { pageTitle: fallbackTitle, pageDescription: fallbackDesc, canonicalPath: canonicalPath });
        return;
      }
      if (!def) {
        const missPayload = { found: false };
        redisClient.set(redisKey, JSON.stringify(missPayload), 'EX', DURATION_SECONDS_SSR_MISS);
        renderWordResult(missPayload);
        return;
      }
      var east = sanitizeMetaText(def.east, 50);
      var phonetic = sanitizeMetaText(def.phonetic, 50);
      var textToRender = [east, phonetic ? '(' + phonetic + ')' : ''].filter(Boolean).join(' ');
      var hitPayload = {
        found: true,
        pageTitle: 'Assyrian word for ' + displayTerm + (textToRender ? ': ' + textToRender : '') + ' | SargonSays',
        pageDescription: sanitizeMetaText(
          'Assyrian word for ' + displayTerm + (textToRender ? ': ' + textToRender : '') + ' in the sargonsays.com English Assyrian Dictionary. Audio, script, and phonetic translations in Eastern and Western dialects.',
          160
        )
      };
      redisClient.set(redisKey, JSON.stringify(hitPayload), 'EX', DURATION_SECONDS_REDIS_DEFAULT);
      renderWordResult(hitPayload);
    }

    if (isAscii) {
      const wordQuery = (normalizedTerm === 'true' || normalizedTerm === 'false')
        ? { $in: [normalizedTerm, normalizedTerm.toUpperCase()] }
        : normalizedTerm;

      db.collection('DictionaryWordDefinitionList').aggregate([
        { $match: { word: wordQuery } },
        { $sort: { boost: -1 } },
        { $limit: 1 },
        {
          $lookup: {
            from: 'DictionaryDefinition',
            localField: 'dictionary_definition',
            foreignField: '_id',
            as: 'definition'
          }
        },
        { $unwind: '$definition' }
      ]).toArray(function(err, result) {
        finishLookup(err, result && result[0] ? result[0].definition : null);
      });
    } else {
      db.collection('DictionaryDefinition').find(
        { '$text': { '$search': normalizedTerm } },
        { score: { '$meta': 'textScore' } }
      ).sort({ score: { '$meta': 'textScore' } }).limit(1).toArray(function(err, result) {
        finishLookup(err, result && result[0] ? result[0] : null);
      });
    }
  }

  redisClient.get(redisKey, function(redisErr, cached) {
    if (!redisErr && cached) {
      try {
        renderWordResult(JSON.parse(cached));
        return;
      } catch (e) {
        // Fall through to MongoDB on malformed cache entry
      }
    }
    queryMongoAndCache();
  });
}

app.get('/word/:searchTerm', handleWordRoute);
app.get('/word/:searchTerm/:indexEntry', handleWordRoute);

app.get('/api/autosuggest/:searchTerm', function(req, res){
  res.setHeader('Content-Type', 'application/json');
  const redisKey = 'autosuggest/' + req.params.searchTerm

  redisClient.get(redisKey, (err, result) => {
    if (result){
      //logger.info("Reading autosuggest from cache")
      return res.status(200).send(result);
    }else {
      //logger.info("Reading autosuggest from db")
      app.locals.db.collection('DictionaryWordDefinitionList').find({"word":new RegExp('^'+req.params.searchTerm)}).limit(50).sort( { "boost": -1 } ).toArray(function (err, result) {
        if (err || !result || !result[0]) {
          logger.info("error fetching autosuggest" + err)
        } else {
          redisClient.set(redisKey,JSON.stringify(result),'EX',DURATION_SECONDS_REDIS_DEFAULT)
          res.send(result);
        }
      })
    }
  })
})

app.get('/proverbs', function(req, res) {
  renderPage(res, {
    pageTitle: 'Assyrian Proverbs and Quotes | SargonSays Dictionary',
    pageDescription: 'Explore traditional Assyrian proverbs, quotes, and idiomatic expressions with English translations and meanings.',
    canonicalPath: '/proverbs'
  });
});

app.get('/phrases', function(req, res) {
  renderPage(res, {
    pageTitle: 'Assyrian Conversational Phrases | SargonSays Dictionary',
    pageDescription: 'Common conversational Assyrian Sureth phrases with audio pronunciation, Syriac script, and Eastern and Western phonetics.',
    canonicalPath: '/phrases'
  });
});

app.get('/trends', function(req, res) {
  renderPage(res, {
    pageTitle: 'Trending Assyrian Dictionary Searches | SargonSays',
    pageDescription: 'See the most popular English to Assyrian dictionary searches, live statistics, and recent updates on sargonsays.com.',
    canonicalPath: '/trends'
  });
});

app.get('/searchkey/:searchkeynum', function(req, res) {
  const rawKey = req.params.searchkeynum || '';
  if (!/^\d{1,9}$/.test(rawKey)) {
    renderPage(res, {
      status: 404,
      pageTitle: 'Definition Not Found | SargonSays Dictionary',
      canonicalPath: null,
      robotsContent: 'noindex, follow'
    });
    return;
  }

  const keyNum = parseInt(rawKey, 10);
  const canonicalPath = '/searchkey/' + keyNum;
  const fallbackTitle = 'Assyrian Definition #' + keyNum + ' | SargonSays Dictionary';
  const db = app.locals.db;

  if (!db) {
    renderPage(res, { pageTitle: fallbackTitle, canonicalPath: canonicalPath });
    return;
  }

  const redisKey = 'ssr/searchkey/' + keyNum;

  function renderSearchKeyResult(payload) {
    if (!payload.found) {
      renderPage(res, {
        status: 404,
        pageTitle: 'Definition Not Found | SargonSays Dictionary',
        canonicalPath: null,
        robotsContent: 'noindex, follow'
      });
      return;
    }
    renderPage(res, {
      pageTitle: payload.pageTitle,
      pageDescription: payload.pageDescription,
      canonicalPath: canonicalPath
    });
  }

  function queryMongoAndCache() {
    db.collection('DictionaryDefinition').find({ 'searchkeynum': keyNum }).limit(1).toArray(function(err, result) {
      if (err) {
        logger.info('error fetching SSR searchkey metadata: ' + err);
        renderPage(res, { pageTitle: fallbackTitle, canonicalPath: canonicalPath });
        return;
      }
      if (!result || !result[0]) {
        const missPayload = { found: false };
        redisClient.set(redisKey, JSON.stringify(missPayload), 'EX', DURATION_SECONDS_SSR_MISS);
        renderSearchKeyResult(missPayload);
        return;
      }
      const def = result[0];
      const englishTitle = sanitizeMetaText(def.english_short || def.english, 60);
      const englishDesc = sanitizeMetaText(def.english_short || def.english, 90);
      const east = sanitizeMetaText(def.east, 50);
      const phonetic = sanitizeMetaText(def.phonetic, 50);
      const assyrianPart = [east, phonetic ? '(' + phonetic + ')' : ''].filter(Boolean).join(' ');
      const titleSummary = [englishTitle, assyrianPart].filter(Boolean).join(' — ');
      const descSummary = [englishDesc, assyrianPart].filter(Boolean).join(' — ');

      const hitPayload = {
        found: true,
        pageTitle: (titleSummary ? 'Assyrian: ' + titleSummary : 'Assyrian Definition #' + keyNum) + ' | SargonSays',
        pageDescription: sanitizeMetaText(
          (descSummary ? descSummary + ' — ' : '') + 'Assyrian Sureth definition, script, phonetics, and audio on sargonsays.com.',
          160
        )
      };
      redisClient.set(redisKey, JSON.stringify(hitPayload), 'EX', DURATION_SECONDS_REDIS_DEFAULT);
      renderSearchKeyResult(hitPayload);
    });
  }

  redisClient.get(redisKey, function(redisErr, cached) {
    if (!redisErr && cached) {
      try {
        renderSearchKeyResult(JSON.parse(cached));
        return;
      } catch (e) {
        // Fall through to MongoDB on malformed cache entry
      }
    }
    queryMongoAndCache();
  });
});

app.get('/searchkey/*', function(req, res) {
  renderPage(res, {
    status: 404,
    pageTitle: 'Definition Not Found | SargonSays Dictionary',
    canonicalPath: null,
    robotsContent: 'noindex, follow'
  });
});

app.get('/names', function(req, res) {
  renderPage(res, {
    pageTitle: 'Assyrian Names and Meanings | SargonSays Dictionary',
    pageDescription: 'Browse Assyrian names and their meanings with Syriac script and pronunciation on sargonsays.com.',
    canonicalPath: '/names'
  });
});

app.get('/alphabet', function(req, res) {
  renderPage(res, {
    pageTitle: 'Assyrian Alphabet (Syriac Script & Pronunciation) | SargonSays',
    pageDescription: 'Learn the Assyrian (Syriac) alphabet with letter forms, sounds, and pronunciation guides on sargonsays.com.',
    canonicalPath: '/alphabet'
  });
});

app.get('/about', function(req, res) {
  renderPage(res, {
    pageTitle: 'About SargonSays English Assyrian Dictionary',
    pageDescription: 'Learn about the SargonSays English to Assyrian Sureth dictionary, data sources, phonetic key, and open-source project.',
    canonicalPath: '/about'
  });
});

app.get('/tools', function(req, res) {
  renderPage(res, {
    pageTitle: 'Assyrian Language Tools & Root Words | SargonSays',
    pageDescription: 'Explore Assyrian root words, derived word graphs, and language tools on sargonsays.com.',
    canonicalPath: '/tools'
  });
});

app.get('/roots', function(req, res) {
  renderPage(res, {
    pageTitle: 'Assyrian Root Words | SargonSays Dictionary',
    pageDescription: 'Explore Assyrian triliteral root words and their derived vocabulary on sargonsays.com.',
    canonicalPath: '/roots'
  });
});

app.get('/support', function(req, res) {
  renderPage(res, {
    pageTitle: 'Support SargonSays | Keep Assyrian Alive',
    pageDescription: 'Support the open-source SargonSays English to Assyrian dictionary and help preserve the Assyrian language.',
    canonicalPath: '/support'
  });
});

app.get('/suggest', function(req, res) {
  renderPage(res, {
    pageTitle: 'Suggest a Translation | SargonSays Dictionary',
    pageDescription: 'Request a new English to Assyrian word or phrase translation to be added to sargonsays.com.',
    canonicalPath: '/suggest'
  });
});

app.get('/thanks', function(req, res) {
  renderPage(res, {
    pageTitle: 'Thank You | SargonSays Dictionary',
    canonicalPath: null,
    robotsContent: 'noindex, nofollow'
  });
});

app.get('/login', function(req, res) {
  renderPage(res, {
    pageTitle: 'Login | SargonSays Dictionary',
    canonicalPath: null,
    robotsContent: 'noindex, nofollow'
  });
});

app.get(['/admin', '/admin/*'], function(req, res) {
  renderPage(res, {
    pageTitle: 'Admin | SargonSays Dictionary',
    canonicalPath: null,
    robotsContent: 'noindex, nofollow'
  });
});

app.get('/updates', function(req, res) {
  renderPage(res, {
    pageTitle: 'Recent Dictionary Updates | SargonSays',
    pageDescription: 'See the latest Assyrian words, phrases, and definitions added to sargonsays.com.',
    canonicalPath: '/updates'
  });
});

app.post('/api/supporter/verify', supporterRateLimiter, function(req, res) {
  const expected = (process.env.SUPPORTER_CODE || '').trim();
  const submitted = (req.body && typeof req.body.code === 'string') ? req.body.code.trim() : '';
  if (!expected || !submitted) {
    return res.status(200).json({ valid: false });
  }
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  const submittedHash = crypto.createHash('sha256').update(submitted).digest();
  const valid = crypto.timingSafeEqual(expectedHash, submittedHash);
  return res.status(200).json({ valid: valid });
});

function removeDuplicatesBy(keyFn, array) {
  var mySet = new Set();
  return array.filter(function(x) {
    var key = keyFn(x), isNew = !mySet.has(key);
    if (isNew) mySet.add(key);
    return isNew;
  });
}

app.get('/api/names', function(req, res) {
  const redisKey = 'names'
  res.setHeader('Content-Type', 'application/json');
  redisClient.get(redisKey, (err, result) => {
    if (result) {
      return res.status(200).send(result);
    } else {
      logger.info('reading names from db')
      app.locals.db.collection('DictionaryDefinition').find({'partofspeech': 'name'}, {'english_short': 1, 'east': 1, 'wordform': 1, 'definition_arr': 1, 'arabic': 1, 'searchkeynum': 1}).sort( {'english_short': 1 } ).toArray(function(err, result) {
        if (err) {
          logger.info("error fetching names" + err)
          return res.status(500).json({ error: 'Failed to load names' });
        } else if (!result || !result[0]) {
          return res.status(200).json([]);
        } else {
          redisClient.set(redisKey, JSON.stringify(result),'EX',DURATION_SECONDS_REDIS_DEFAULT)
          res.send(result);
        }
      })
    }
  })
})

app.get('/api/proverb', function(req, res) {
  res.setHeader('Content-Type', 'application/json');
  redisClient.get('proverbs', (err, result) => {
    if (result){
      return res.status(200).send(result);
    }else {
      logger.info("reading proverbs from db")
      app.locals.db.collection('Proverb').find().toArray(function (err, result) {
        if (err || !result || !result[0]) {
          logger.info("error fetching proverbs" + err)
        }else {
          //logger.info(result, typeof result);
          redisClient.set('proverbs',JSON.stringify(result),'EX',DURATION_SECONDS_REDIS_DEFAULT)
          res.send(result);
        }
      })
    }
  })
  
});

app.get('/api/roots', function(req, res) {
  const redisKey = 'roots'
  res.setHeader('Content-Type', 'application/json');
  redisClient.get(redisKey, (err, result) => {
    if (result) {
      return res.status(200).send(result);
    } else {
      logger.info('reading roots from db')
      app.locals.db.collection('DictionaryDefinition').find({"partofspeech":{ $eq :"root"}}).sort( { "east": 1 } ).toArray(function (err, result) {
        if (err || !result || !result[0]) {
          logger.info("error fetching roots" + err)
        } else {
          redisClient.set(redisKey, JSON.stringify(result),'EX',DURATION_SECONDS_REDIS_DEFAULT)
          res.send(result);
        }
      })
    }
  })
})

app.get('/api/derived/:root', function(req, res) {
  const redisKey = 'derived/' + req.params.root
  res.setHeader('Content-Type', 'application/json');
  redisClient.get(redisKey, (err, result) => {
    if (result) {
      return res.status(200).send(result);
    } else {
      logger.info('reading derived from db')
      app.locals.db.collection('DictionaryDefinition').find({"root":req.params.root}).sort( { "east": 1 } ).toArray(function (err, result) {
        if (err || !result || !result[0]) {
          logger.info("error fetching derived words" + err)
        } else {
          redisClient.set(redisKey, JSON.stringify(result),'EX',DURATION_SECONDS_REDIS_DEFAULT)
          res.send(result);
        }
      })
    }

  })
})


app.get('/api/phrases', function(req, res) {
  res.setHeader('Content-Type', 'application/json');
  redisClient.get('phrases', (err, result) => {
    if (result) {
      return res.status(200).send(result);
    }else {
      logger.info('reading phrases from db')
      app.locals.db.collection('DictionaryDefinition').find({"partofspeech":{ $eq :"phrase"}}).sort( { "english": 1 } ).toArray(function (err, result) {
        if (err || !result || !result[0]) {
          logger.info("error fetching phrases" + err)
        } else {
          redisClient.set('phrases', JSON.stringify(result),'EX',DURATION_SECONDS_REDIS_DEFAULT)
          res.send(result);
        }
      })
    }

  })
})

app.get('/api/stats/dictionarydefinition', function(req, res) {
  res.setHeader('Content-Type', 'application/json');
  const redisKey = 'stats/dictionarydefinition'
  redisClient.get(redisKey, (err, result) => {
    if(result) {
      return res.status(200).send(result)
    }else {
      logger.info('reading stats/dictionarydefinition from db')
      app.locals.db.collection('DictionaryDefinition').count().then(result => { 
        redisClient.set(redisKey, JSON.stringify(result), 'EX',DURATION_SECONDS_REDIS_DEFAULT)
                res.send(result)
      }).catch((err) => {
        logger.info("error fetching stats/dictionarydefinition from db")
        logger.info(err)
      })
    }
  })
})

app.get('/api/stats/queries', function(req, res) {
  res.setHeader('Content-Type', 'application/json');
  const redisKey = 'stats/queries'
  redisClient.get(redisKey, (err, result) => {
    if(result) {
      return res.status(200).send(result)
    }else {
      logger.info('reading stats/queries from db')
      app.locals.db.collection('SearchStat').aggregate([
        {
          $group:
            {
              _id : 1,
              count: { $sum: "$queries" }
            }}]).toArray(function (err, result) { 
              if(err){
                logger.info("error fetching stats/queries from db")
                logger.info(err)
              }else {
                redisClient.set(redisKey, JSON.stringify(result), 'EX',10800)
                res.send(result)
              }
            })
    }

  })

}
)

app.get('/api/searchstats', function(req, res) {
  res.setHeader('Content-Type', 'application/json');
  const redisKey = 'searchstats'
  redisClient.get(redisKey, (err, result) => {
    if (result) {
      return res.status(200).send(result)
    } else {
      logger.info('reading searchstats from db')
      app.locals.db.collection('SearchStat').find().limit(250).sort({queries:-1}).toArray(function (err, result) {
        if(err){
          logger.info("error fetching searchstats from db ")
          logger.info(err)
        }else {
          redisClient.set(redisKey, JSON.stringify(result),'EX',10800)
          res.send(result)
        }
      })
    }
  })
})



app.get('/api/verified', function(req, res) {
  res.setHeader('Content-Type', 'application/json')
  const redisKey = 'verified'

  redisClient.get(redisKey, (err, result) => {
    if (result) {
      return res.status(200).send(result)
    } else {
      logger.info('reading verified from db')
      app.locals.db.collection('DictionaryWordDefinitionList').find({boost: 100}).limit(350).toArray(function (err, result) {
        if(err){
          logger.info("error fetching verified from db ")
          logger.info(err)
        }else {
          redisClient.set(redisKey, JSON.stringify(result),'EX',DURATION_SECONDS_REDIS_DEFAULT)
          res.send(result)
        }
      })
    }
  })

})

app.get('/api/word/search/:searchTerm', function(req, res) {
  res.setHeader('Content-Type', 'application/json');
  const redisKey = 'word/search/' + req.params.searchTerm

  const useragent = req.header('user-agent')
  var isWebRequest = true;
  //so that we don't log curl requests that prime the cache
  if(useragent && useragent.startsWith("curl")){
    isWebRequest = false;
  }

  
  var ip = (req.headers['x-forwarded-for'] || '').split(',').pop() || 
         req.connection.remoteAddress || 
         req.socket.remoteAddress || 
         req.connection.socket.remoteAddress

  var appendMessage = ":remoteIp:" + ip + ":userAgent:" + useragent
  

  var isEnglish = /^[a-zA-Z0-9]/.test(req.params.searchTerm)
  if(!isEnglish){
    console.log("Assyrian search")
    logger.info(req.params.searchTerm + appendMessage)
    app.locals.db.collection('DictionaryDefinition').find({"$text": {"$search": req.params.searchTerm}}, {score: {"$meta": 'textScore'}}).limit(300).sort({score: {"$meta": 'textScore'}}).toArray(function (err, result) {
      if (err || !result || !result[0]) {
        logger.info("error fetching Assyrian search results " + err)
        //for some reason, this line must not be deleted
        res.send(result);
      }else{
        var output = []
        
        var index;
        for (index=0; index<result.length; index++){
          var item = result[index];
          
          output.push({
            "_id":item["searchkeynum"],
            "word":"",
            "boost":0,
            "searchkeynum":item["searchkeynum"],
            "definition":item
          }
          );
        }
        res.send(output);
      }
      
    })
  }
  else{
    redisClient.get(redisKey, (err, result) => {
      if (result) {
        if(isWebRequest)logger.info(':CACHE:SearchResult:'+req.params.searchTerm + appendMessage)
        return res.status(200).send(result);
      }else {
        if(isWebRequest)logger.info(':DB:SearchResult:'+req.params.searchTerm + appendMessage)
          app.locals.db.collection('DictionaryWordDefinitionList').aggregate([
            { $match: { word: { $eq: req.params.searchTerm }}},
            { $limit : 50},
            { $sort : { "boost": -1 }},
            {
              $lookup:
                {
                  from: "DictionaryDefinition",
                  localField: "dictionary_definition",
                  foreignField: "_id",
                  as: "definition"
                }
           },
          {"$unwind":"$definition"}
        ]).toArray(function (err, result) {
          if (err || !result || !result[0]) {
            logger.info("error fetching search results " + err)
            //for some reason, this line must not be deleted
            res.send(result);
          } else {
            redisClient.set(redisKey, JSON.stringify(result),'EX',DURATION_SECONDS_REDIS_DEFAULT)
            res.send(result);
          }
        })
      }
  
    })
  }
})


// used by the popup modal when showing the tag cloud "Related Searches"
app.get('/api/searchkeynum/related/:searchkeynum', function(req, res) {
  res.setHeader('Content-Type', 'application/json')
  const redisKey = 'searchkeynum/related/' + req.params.searchkeynum

  redisClient.get(redisKey, (err, result) => {
    if(result) {
      return res.status(200).send(result);
    }else {
      logger.info('reading /api/searchkeynum/related from db')
      app.locals.db.collection('DictionaryWordDefinitionList').find({'searchkeynum': parseInt(req.params.searchkeynum)}).limit(30).sort({boost:-1}).toArray(function(err, result) {
        if (err || !result || !result[0]) {
          logger.info("Couldn't find related searchkeynum from db " +  req.params.searchkeynum)
          logger.info(err)
        }else {
          redisClient.set(redisKey, JSON.stringify(result),'EX',DURATION_SECONDS_REDIS_DEFAULT)
          res.send(result)
        }
      })
    }
  })
})

app.post('/api/word/request/:searchTerm', emailRateLimiter, function(req, res) {
  res.setHeader('Content-Type', 'application/json')

  console.log("/api/word/request/:", req.params.searchTerm + " : " + req.body.email)

  var recipients = "assyrian-app-dictionary@googlegroups.com";
  if(req.body.email && req.body.email !==""){
      recipients += ", "+req.body.email;
  }

  var searchTerm = req.params.searchTerm.trim();
  if(searchTerm.length>155){
    searchTerm = searchTerm.substring(0,154)
  }

  if(queueRequestedWords.includes(searchTerm)){
    res.status(429).send("Word already submitted")
    return
  }else{
    queueRequestedWords.push(searchTerm)
    if(queueRequestedWords.length>20){
      queueRequestedWords.shift();//remove the oldest item
    }
  }

  const mailgunClient = mailgun;

  const data = {
    from: mailgunClient.emailFrom,
    to: recipients,
    subject: "Translation Request : " + searchTerm,
    html:  "Translation Request Submitted via <a href='sargonsays.com'>sargonsays.com</a> site: " + searchTerm
  }
  
  mailgunClient.messages().send(data, function (err, body) {
    //If there is an error, render the error page
    if (err) {
        //res.render('error', { error : err});
        console.log("got an error: ", err);
    }
    //Else we can greet    and leave
    else {
        //We pass the variable "email" from the url parameter in an object rendered by Jade
        //res.render('submitted', { email : req.params.mail });
        console.log(body);
    }
  })  
  
    res.sendStatus(200)
})

app.put('/api/cache/del/:searchTerm', function(req, res) {
  res.setHeader('Content-Type', 'application/json')
  const redisKey = 'word/search/' + req.params.searchTerm
  redisClient.del(redisKey, function(err, response){
    console.log("Redis Del", response)
    if(response == 1){
      res.sendStatus(200)
    }else{
      res.sendStatus(500)
    }
    //res.send(response)
  })
})

// used in the searchkeynum detail page via TodoDetail.js (sargonsays.com/searchkey/53064)
app.get('/api/searchkeynum/:searchkeynum', function(req, res) {
  res.setHeader('Content-Type', 'application/json')
  const redisKey = 'searchkeynum/' + req.params.searchkeynum

  redisClient.get(redisKey, (err, result) => {
    if(result) {
      return res.status(200).send(result);
    }else {
      logger.info('reading /api/searchkeynum from db')
      app.locals.db.collection('DictionaryDefinition').find({'searchkeynum': parseInt(req.params.searchkeynum)}).toArray(function(err, result) {
        if (err || !result || !result[0]) {
          logger.info("Couldn't find DictionaryDefinition searchkeynum from db " +  req.params.searchkeynum)
          logger.info(err)
        }else {
          redisClient.set(redisKey, JSON.stringify(result),'EX',DURATION_SECONDS_REDIS_DEFAULT)
          res.send(result)
        }
      })
    }
  })


})


// used after a user performs a search. this is the bottom of the page "Searches related to"
app.get('/api/word/related/:searchTerm', function(req, res) {
  res.setHeader('Content-Type', 'application/json');
  const redisKey = 'word/related/' + req.params.searchTerm
  redisClient.get(redisKey, (err, result) => {
    if(result) {
      return res.status(200).send(result);
    }else {
      app.locals.db.collection('DictionaryWordDefinitionList').find({"$text": {"$search": req.params.searchTerm}}, {score: {"$meta": 'textScore'}}).limit(300).sort({score: {"$meta": 'textScore'}}).toArray(function (err, result) {
        logger.info('reading api/word/related from db')
        //db.collection('DictionaryWordDefinitionList').find({"word":req.params.searchTerm}).limit(1).sort( { boost: -1 } ).toArray(function (err, result) {
          if (err || !result || !result[0]) {
            logger.info("error")
          }else {
            resultArr = removeDuplicatesBy(x => x.word, result);
            redisClient.set(redisKey, JSON.stringify(resultArr),'EX',DURATION_SECONDS_REDIS_DEFAULT)
            res.send(resultArr);
          }
        })
    }
  })
  // res.send(JSON.stringify({ a: 1 }, null, 3));
})

app.use('/api', function(req, res) {
  res.status(404).json({ error: 'Not found' });
});

app.get('*', function(req, res) {
  renderPage(res, {
    status: 404,
    pageTitle: 'Page Not Found | SargonSays Dictionary',
    pageDescription: DEFAULT_DESCRIPTION,
    canonicalPath: null,
    robotsContent: 'noindex, follow'
  });
});

//app.listen(port, host, function(err) {
  MongoClient.connect(connectionString, function (err, db) {
    if (err) {
      //res.send(JSON.stringify({ error: "couldn't connect to db" }, null, 3));
      console.error("couldn't connect to mongo", err);
      logger.info("couldn't connect to mongo ")
      logger.info(err)
      return
    }else {
      app.locals.db = db;
      app.listen(port, function(error) {
        if (error) {
          console.error(error);
          logger.info(error);
          return;
        }
        logger.info('Listening at ' + host + ':' + port);
      });
    }
  });