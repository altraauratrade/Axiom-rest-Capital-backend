const express = require('express');
const createHttpError = require('http-errors');
const morgan = require('morgan');
const mongoose = require('mongoose');
require('dotenv').config();
const session = require('express-session');
const connectFlash = require('connect-flash');
const MongoStore = require('connect-mongo');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { requireAuth, requireAdmin, checkUser } = require('./utils/authMiddleware');

const app = express();
app.use(morgan('dev'));

function normalizeOrigin(url) {
  if (!url) return null;
  return String(url).trim().replace(/\/$/, '');
}

const isProduction = String(process.env.NODE_ENV || '').toLowerCase() === 'production';

const allowedOrigins = [
  normalizeOrigin(process.env.FRONTEND_URL),
  normalizeOrigin(process.env.BRAND_WEBSITE_URL),
  normalizeOrigin(process.env.CORS_ORIGIN),
  'https://axiom-crest-capital.onrender.com',
  'http://127.0.0.1:5500',
  'http://localhost:5500',
  'http://127.0.0.1:3000',
  'http://localhost:3000',
  'http://127.0.0.1:5501',
  'http://localhost:5501'
].filter(Boolean);

// Support comma-separated FRONTEND_URL / CORS_ORIGIN lists
String(process.env.FRONTEND_URL || '')
  .split(',')
  .concat(String(process.env.CORS_ORIGIN || '').split(','))
  .map((s) => normalizeOrigin(s))
  .filter(Boolean)
  .forEach((o) => {
    if (!allowedOrigins.includes(o)) allowedOrigins.push(o);
  });

const allowedSet = new Set(allowedOrigins);

app.use(cors({
  origin: function (origin, callback) {
    // Same-origin / server-to-server / mobile webviews
    if (!origin) return callback(null, true);
    const normalized = normalizeOrigin(origin);
    if (allowedSet.has(normalized)) {
      return callback(null, true);
    }
    // Allow any *.onrender.com frontend while you finalize FRONTEND_URL
    try {
      const host = new URL(normalized).hostname;
      if (host.endsWith('.onrender.com')) {
        return callback(null, true);
      }
    } catch (_) {}
    console.warn('CORS blocked origin:', origin, 'allowed:', [...allowedSet]);
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept']
}));

app.use(cookieParser());
app.use(express.static('public'));

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'axiom-api', time: new Date().toISOString() });
});

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

const MONGODB_URI = String(process.env.MONGODB_URI || '').trim();
if (!MONGODB_URI) {
  console.error('FATAL: MONGODB_URI is not set. On Render, add it under Environment → Environment Variables.');
  process.exit(1);
}
if (!/^mongodb(\+srv)?:\/\//i.test(MONGODB_URI)) {
  console.error('FATAL: MONGODB_URI must start with mongodb:// or mongodb+srv://. Current value starts with:', MONGODB_URI.slice(0, 30));
  process.exit(1);
}

app.set('trust proxy', 1);
app.use(session({
  name: 'connect.sid',
  secret: process.env.SESSION_SECRET || process.env.JWT_SECRET || 'piuscandothis',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: isProduction ? 'none' : 'lax',
    secure: isProduction,
    maxAge: 24 * 60 * 60 * 1000,
    path: '/'
  },
  // connect-mongo v5+ API (mongoUrl). Do NOT use the old v3 mongooseConnection API.
  store: MongoStore.create({
    mongoUrl: MONGODB_URI,
    ttl: 24 * 60 * 60
  })
}));

app.use(connectFlash());
app.use((req, res, next) => {
  res.locals.messages = req.flash();
  next();
});

app.use(checkUser);

app.use('/', require('./routes/index.route'));
app.use('/auth', require('./routes/auth.route'));
app.use('/user', requireAuth, require('./routes/user.route'));
app.use('/admin', requireAuth, requireAdmin, require('./routes/admin.route'));

app.use((req, res, next) => next(createHttpError.NotFound()));

app.use((error, req, res, next) => {
  if (error.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: error.message, success: false });
  }
  if (error && error.code === 11000) {
    return res.status(409).json({ success: false, message: 'A record with that value already exists', errors: error.keyPattern || {} });
  }
  error.status = error.status || 500;
  res.status(error.status).json({
    error: error.message || 'Internal Server Error',
    status: error.status,
    success: false,
    message: error.status ? error.message : 'Internal Server Error'
  });
});

const PORT = Number(process.env.PORT) || 3000;

mongoose
  .connect(MONGODB_URI)
  .then(() => {
    console.log('Database connected');

    // Start background jobs ONLY after MongoDB is connected
    // (starting them earlier causes "buffering timed out" errors)
    const { startFeatureLifecycle } = require('./services/featureLifecycle.service');
    const { startMarketPriceRefresh } = require('./services/marketPrice.service');
    startFeatureLifecycle();
    startMarketPriceRefresh();

    // Bind 0.0.0.0 so Render's port scanner can detect the open port
    app.listen(PORT, '0.0.0.0', () => {
      // console.log('Backend listening on http://0.0.0.0:' + PORT);
      console.log('Backend listening on http://127.0.0.1:' + PORT);
    });
  })
  .catch((err) => {
    console.error('MongoDB connection failed:', err.message);
    console.error('Check that MONGODB_URI is set correctly on Render (Environment Variables).');
    console.error('Use the mongodb+srv:// form from Atlas (Connect → Drivers), not the long host:port seed list.');
    process.exit(1);
  });

module.exports = app;

