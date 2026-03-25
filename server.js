const express = require('express');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const cookieParser = require('cookie-parser');
const PDFDocument = require('pdfkit');
const XLSX = require('xlsx');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const SECRET_KEY = process.env.JWT_SECRET || 'finance_secret_key_123';

function formatCurrency(amt) {
  return new Intl.NumberFormat('en-BD', { style: 'currency', currency: 'BDT' }).format(amt || 0).replace('BDT', 'TK');
}

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(express.static('.'));

let db;

function initDatabase() {
  try {
    if (db) {
      try {
        db.close();
      } catch (e) {
        console.error('Error closing database:', e);
      }
    }
    console.log('Initializing database: finance.db');
    db = new Database('finance.db');
    global.db = db;
    
    // Enable WAL mode for better performance and concurrency
    db.pragma('journal_mode = WAL');
    
    // Test write
    db.prepare('CREATE TABLE IF NOT EXISTS _init_test (id INTEGER PRIMARY KEY)').run();
    db.prepare('DROP TABLE _init_test').run();
    
    console.log('Database connected and verified as writable.');

    // Database Initialization
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE,
        password TEXT,
        role TEXT DEFAULT 'user',
        full_name TEXT,
        phone_number TEXT,
        occupation TEXT,
        profile_photo TEXT,
        address TEXT,
        used_purpose TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS login_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        login_time DATETIME DEFAULT CURRENT_TIMESTAMP,
        ip_address TEXT,
        device TEXT,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        name TEXT,
        type TEXT,
        balance REAL DEFAULT 0,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS income (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        date TEXT,
        type TEXT, -- Personal or Business
        source TEXT,
        account_id INTEGER,
        amount REAL,
        note TEXT,
        FOREIGN KEY(user_id) REFERENCES users(id),
        FOREIGN KEY(account_id) REFERENCES accounts(id)
      );

      CREATE TABLE IF NOT EXISTS expenses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        date TEXT,
        type TEXT, -- Personal or Business
        category TEXT,
        account_id INTEGER,
        amount REAL,
        note TEXT,
        FOREIGN KEY(user_id) REFERENCES users(id),
        FOREIGN KEY(account_id) REFERENCES accounts(id)
      );

      CREATE TABLE IF NOT EXISTS credit_cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        card_name TEXT,
        card_number TEXT,
        bank_name TEXT,
        card_type TEXT,
        credit_limit REAL,
        outstanding REAL DEFAULT 0,
        due_date INTEGER,
        billing_date INTEGER,
        minimum_payment REAL DEFAULT 0,
        last_payment REAL DEFAULT 0,
        last_payment_date TEXT,
        status TEXT DEFAULT 'Active',
        FOREIGN KEY(user_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS credit_card_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        card_id INTEGER,
        account_id INTEGER,
        date TEXT,
        amount REAL,
        type TEXT, -- 'purchase' or 'payment'
        purpose TEXT,
        note TEXT,
        FOREIGN KEY(user_id) REFERENCES users(id),
        FOREIGN KEY(card_id) REFERENCES credit_cards(id),
        FOREIGN KEY(account_id) REFERENCES accounts(id)
      );

      CREATE TABLE IF NOT EXISTS contacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        name TEXT,
        phone TEXT,
        address TEXT,
        note TEXT,
        photo TEXT,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        message TEXT,
        type TEXT,
        is_read INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS user_settings (
        user_id INTEGER PRIMARY KEY,
        theme TEXT DEFAULT 'dark',
        background_image TEXT,
        FOREIGN KEY(user_id) REFERENCES users(id)
      );
    `);

    // Migration: Add account_id to credit_card_transactions if it doesn't exist
    try {
      const columns = db.prepare('PRAGMA table_info(credit_card_transactions)').all();
      if (!columns.find(c => c.name === 'account_id')) {
        db.prepare('ALTER TABLE credit_card_transactions ADD COLUMN account_id INTEGER').run();
        console.log('Migration: Added account_id to credit_card_transactions');
      }
    } catch (e) {
      console.error('Migration error:', e);
    }

    // Seed default admin user if none exists
    const userCount = db.prepare('SELECT COUNT(*) as count FROM users').get().count;
    if (userCount === 0) {
      const hashedPassword = bcrypt.hashSync('admin', 10);
      db.prepare('INSERT INTO users (username, password, role, full_name) VALUES (?, ?, ?, ?)').run('admin', hashedPassword, 'admin', 'System Admin');
      console.log('Default admin user created: admin / admin');
    }
  } catch (err) {
    console.error('Database initialization failed:', err);
    if (!db) process.exit(1);
  }
}

initDatabase();

// Auth Middleware
const authenticateToken = (req, res, next) => {
  const token = req.cookies.token;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });

  jwt.verify(token, SECRET_KEY, (err, user) => {
    if (err) return res.status(401).json({ error: 'Unauthorized' });
    req.user = user;
    next();
  });
};

// Multer for Photo Uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, '.'),
  filename: (req, file, cb) => {
    const prefix = file.fieldname === 'profile_photo' ? 'profile_' : 'contact_';
    cb(null, prefix + Date.now() + path.extname(file.originalname));
  }
});
const upload = multer({ storage });

// --- API Routes ---

// Auth
app.post('/api/register', upload.single('profile_photo'), async (req, res) => {
  const { username, password, full_name, phone_number, occupation, address, used_purpose } = req.body;
  const profile_photo = req.file ? req.file.filename : null;
  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const result = db.prepare('INSERT INTO users (username, password, full_name, phone_number, occupation, profile_photo, address, used_purpose) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      username, hashedPassword, full_name, phone_number, occupation, profile_photo, address, used_purpose
    );
    db.prepare('INSERT INTO user_settings (user_id) VALUES (?)').run(result.lastInsertRowid);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: 'Username already exists' });
  }
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (user && await bcrypt.compare(password, user.password)) {
    const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, SECRET_KEY, { expiresIn: '24h' });
    res.cookie('token', token, { httpOnly: true, secure: true, sameSite: 'none' });
    
    const ip = req.ip || req.connection.remoteAddress;
    const device = req.headers['user-agent'];
    db.prepare('INSERT INTO login_history (user_id, ip_address, device) VALUES (?, ?, ?)').run(user.id, ip, device);
    
    res.json({ success: true, user: { id: user.id, username: user.username, role: user.role } });
  } else {
    res.status(401).json({ error: 'Invalid credentials' });
  }
});

app.post('/api/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ success: true });
});

// Stats & Dashboard
app.get('/api/stats', authenticateToken, (req, res) => {
  const userId = req.user.id;
  console.log(`Fetching stats for user ${userId}`);
  try {
    const incomeRes = db.prepare('SELECT SUM(amount) as total FROM income WHERE user_id = ?').get(userId);
    const totalIncome = incomeRes ? (incomeRes.total || 0) : 0;

    const expenseRes = db.prepare('SELECT SUM(amount) as total FROM expenses WHERE user_id = ?').get(userId);
    const totalExpense = expenseRes ? (expenseRes.total || 0) : 0;

    const accountRes = db.prepare('SELECT SUM(balance) as total FROM accounts WHERE user_id = ?').get(userId);
    const accountBalances = accountRes ? (accountRes.total || 0) : 0;

    const cardRes = db.prepare('SELECT SUM(outstanding) as total FROM credit_cards WHERE user_id = ?').get(userId);
    const creditOutstanding = cardRes ? (cardRes.total || 0) : 0;
    
    const bizIncomeRes = db.prepare('SELECT SUM(amount) as total FROM income WHERE user_id = ? AND type = "Business"').get(userId);
    const bizIncome = bizIncomeRes ? (bizIncomeRes.total || 0) : 0;

    const bizExpenseRes = db.prepare('SELECT SUM(amount) as total FROM expenses WHERE user_id = ? AND type = "Business"').get(userId);
    const bizExpense = bizExpenseRes ? (bizExpenseRes.total || 0) : 0;

    const bizProfit = bizIncome - bizExpense;
    const totalAccounts = db.prepare('SELECT COUNT(*) as count FROM accounts WHERE user_id = ?').get(userId).count;

    console.log(`Stats for user ${userId}: Income=${totalIncome}, Expense=${totalExpense}, Balance=${accountBalances}, Accounts=${totalAccounts}`);

    res.json({
      totalBalance: accountBalances,
      totalIncome,
      totalExpense,
      bizProfit,
      creditOutstanding,
      totalAccounts
    });
  } catch (err) {
    console.error('Error fetching stats:', err);
    res.status(500).json({ error: err.message });
  }
});

// AI Prediction
app.get('/api/predict', authenticateToken, (req, res) => {
  const userId = req.user.id;
  const categoryStats = db.prepare(`
    SELECT category, AVG(amount) as avg_amount 
    FROM expenses 
    WHERE user_id = ? 
    GROUP BY category
  `).all(userId);
  
  const predictedTotal = categoryStats.reduce((sum, item) => sum + item.avg_amount, 0);
  res.json({ predictedTotal, categoryPredictions: categoryStats });
});

// User Profile
app.get('/api/user/profile', authenticateToken, (req, res) => {
  const user = db.prepare('SELECT id, username, role, full_name, phone_number, occupation, profile_photo, address, used_purpose FROM users WHERE id = ?').get(req.user.id);
  res.json(user);
});

app.put('/api/user/profile', authenticateToken, (req, res) => {
  const { full_name, phone_number, occupation, address, used_purpose } = req.body;
  try {
    db.prepare(`
      UPDATE users 
      SET full_name = ?, phone_number = ?, occupation = ?, address = ?, used_purpose = ? 
      WHERE id = ?
    `).run(full_name, phone_number, occupation, address, used_purpose, req.user.id);
    res.json({ success: true });
  } catch (err) {
    console.error('Error updating profile:', err);
    res.status(500).json({ error: err.message });
  }
});

const profileStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = 'uploads/profiles';
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, `${req.user.id}-${Date.now()}${path.extname(file.originalname)}`);
  }
});
const profileUpload = multer({ storage: profileStorage });

app.post('/api/user/profile-photo', authenticateToken, profileUpload.single('photo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const photoPath = req.file.path;
  try {
    db.prepare('UPDATE users SET profile_photo = ? WHERE id = ?').run(photoPath, req.user.id);
    res.json({ success: true, photoPath });
  } catch (err) {
    console.error('Error updating profile photo:', err);
    res.status(500).json({ error: err.message });
  }
});

// Accounts
app.get('/api/accounts', authenticateToken, (req, res) => {
  const accounts = db.prepare('SELECT * FROM accounts WHERE user_id = ?').all(req.user.id);
  res.json(accounts);
});

app.post('/api/accounts', authenticateToken, (req, res) => {
  const { name, type, balance } = req.body;
  const bal = parseFloat(balance) || 0;
  console.log(`Creating account: ${name} with balance ${bal} for user ${req.user.id}`);
  try {
    db.prepare('INSERT INTO accounts (user_id, name, type, balance) VALUES (?, ?, ?, ?)').run(req.user.id, name, type, bal);
    res.json({ success: true });
  } catch (err) {
    console.error('Error creating account:', err);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/accounts/:id', authenticateToken, (req, res) => {
  try {
    const transaction = db.transaction(() => {
      db.prepare('DELETE FROM income WHERE account_id = ? AND user_id = ?').run(req.params.id, req.user.id);
      db.prepare('DELETE FROM expenses WHERE account_id = ? AND user_id = ?').run(req.params.id, req.user.id);
      db.prepare('DELETE FROM accounts WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
    });
    transaction();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Income
app.get('/api/income', authenticateToken, (req, res) => {
  const income = db.prepare('SELECT i.*, a.name as account_name FROM income i JOIN accounts a ON i.account_id = a.id WHERE i.user_id = ? ORDER BY i.date DESC').all(req.user.id);
  res.json(income);
});

app.post('/api/income', authenticateToken, (req, res) => {
  const { date, type, source, account_id, amount, note } = req.body;
  const amt = parseFloat(amount);
  const accId = parseInt(account_id);
  console.log(`Adding income: ${amt} to account ${accId} for user ${req.user.id}`);
  try {
    const transaction = db.transaction(() => {
      db.prepare('INSERT INTO income (user_id, date, type, source, account_id, amount, note) VALUES (?, ?, ?, ?, ?, ?, ?)').run(req.user.id, date, type, source, accId, amt, note);
      db.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ? AND user_id = ?').run(amt, accId, req.user.id);
    });
    transaction();
    res.json({ success: true });
  } catch (err) {
    console.error('Error adding income:', err);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/income/:id', authenticateToken, (req, res) => {
  try {
    const income = db.prepare('SELECT * FROM income WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!income) return res.status(404).json({ error: 'Income not found' });

    const transaction = db.transaction(() => {
      db.prepare('DELETE FROM income WHERE id = ?').run(req.params.id);
      db.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ?').run(income.amount, income.account_id);
    });
    transaction();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Expenses
app.get('/api/expenses', authenticateToken, (req, res) => {
  const expenses = db.prepare('SELECT e.*, a.name as account_name FROM expenses e JOIN accounts a ON e.account_id = a.id WHERE e.user_id = ? ORDER BY e.date DESC').all(req.user.id);
  res.json(expenses);
});

app.post('/api/expenses', authenticateToken, (req, res) => {
  const { date, type, category, account_id, amount, note } = req.body;
  const amt = parseFloat(amount);
  const accId = parseInt(account_id);
  console.log(`Adding expense: ${amt} from account ${accId} for user ${req.user.id}`);
  try {
    const transaction = db.transaction(() => {
      db.prepare('INSERT INTO expenses (user_id, date, type, category, account_id, amount, note) VALUES (?, ?, ?, ?, ?, ?, ?)').run(req.user.id, date, type, category, accId, amt, note);
      db.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ? AND user_id = ?').run(amt, accId, req.user.id);
    });
    transaction();
    res.json({ success: true });
  } catch (err) {
    console.error('Error adding expense:', err);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/expenses/:id', authenticateToken, (req, res) => {
  try {
    const expense = db.prepare('SELECT * FROM expenses WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!expense) return res.status(404).json({ error: 'Expense not found' });

    const transaction = db.transaction(() => {
      db.prepare('DELETE FROM expenses WHERE id = ?').run(req.params.id);
      db.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').run(expense.amount, expense.account_id);
    });
    transaction();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Credit Cards
app.get('/api/credit-cards', authenticateToken, (req, res) => {
  try {
    const cards = db.prepare('SELECT * FROM credit_cards WHERE user_id = ?').all(req.user.id);
    res.json(cards);
  } catch (err) {
    console.error('Error fetching credit cards:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/credit-cards', authenticateToken, (req, res) => {
  console.log('Adding credit card request body:', req.body);
  const { card_name, card_number, bank_name, card_type, credit_limit, expiry, due_date, billing_date } = req.body;
  
  if (!card_name || !card_number || !bank_name) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  try {
    const stmt = db.prepare(`
      INSERT INTO credit_cards (user_id, card_name, card_number, bank_name, card_type, credit_limit, last_payment_date, due_date, billing_date) 
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    
    const result = stmt.run(
      req.user.id, 
      card_name, 
      card_number, 
      bank_name, 
      card_type || 'Visa', 
      parseFloat(credit_limit) || 0, 
      expiry || '', 
      parseInt(due_date) || 1, 
      parseInt(billing_date) || 1
    );
    
    console.log('Card added successfully, ID:', result.lastInsertRowid);
    res.json({ success: true, id: result.lastInsertRowid });
  } catch (err) {
    console.error('Error adding credit card to database:', err);
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

app.put('/api/credit-cards/:id', authenticateToken, (req, res) => {
  console.log(`Updating credit card ${req.params.id}:`, req.body);
  const { card_name, card_number, bank_name, card_type, credit_limit, expiry, due_date, billing_date } = req.body;
  try {
    const stmt = db.prepare(`
      UPDATE credit_cards 
      SET card_name = ?, card_number = ?, bank_name = ?, card_type = ?, credit_limit = ?, last_payment_date = ?, due_date = ?, billing_date = ?
      WHERE id = ? AND user_id = ?
    `);
    
    const result = stmt.run(
      card_name, 
      card_number, 
      bank_name, 
      card_type, 
      parseFloat(credit_limit) || 0, 
      expiry || '', 
      parseInt(due_date) || 1, 
      parseInt(billing_date) || 1, 
      req.params.id, 
      req.user.id
    );

    if (result.changes === 0) {
      return res.status(404).json({ error: 'Card not found or unauthorized' });
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Error updating credit card:', err);
    res.status(500).json({ error: 'Database error: ' + err.message });
  }
});

app.delete('/api/credit-cards/:id', authenticateToken, (req, res) => {
  try {
    db.prepare('DELETE FROM credit_cards WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/credit-cards/transactions', authenticateToken, (req, res) => {
  const txs = db.prepare(`
    SELECT t.*, c.card_name, a.name as account_name
    FROM credit_card_transactions t 
    JOIN credit_cards c ON t.card_id = c.id 
    LEFT JOIN accounts a ON t.account_id = a.id
    WHERE t.user_id = ? 
    ORDER BY t.date DESC
  `).all(req.user.id);
  res.json(txs);
});

app.post('/api/credit-cards/transactions', authenticateToken, (req, res) => {
  const { card_id, date, amount, description, type, account_id } = req.body;
  const amt = parseFloat(amount);
  const cardId = parseInt(card_id);
  const accId = account_id ? parseInt(account_id) : null;
  const txType = type || 'purchase';

  try {
    const transaction = db.transaction(() => {
      db.prepare('INSERT INTO credit_card_transactions (user_id, card_id, account_id, date, amount, type, purpose) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        req.user.id, cardId, accId, date, amt, txType, description
      );
      
      if (txType === 'payment') {
        // Payment decreases outstanding and decreases account balance
        db.prepare('UPDATE credit_cards SET outstanding = outstanding - ? WHERE id = ? AND user_id = ?').run(amt, cardId, req.user.id);
        if (accId) {
          db.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ? AND user_id = ?').run(amt, accId, req.user.id);
        }
      } else {
        // Purchase increases outstanding
        db.prepare('UPDATE credit_cards SET outstanding = outstanding + ? WHERE id = ? AND user_id = ?').run(amt, cardId, req.user.id);
      }
    });
    transaction();
    res.json({ success: true });
  } catch (err) {
    console.error('Error adding credit card transaction:', err);
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/credit-cards/transactions/:id', authenticateToken, (req, res) => {
  try {
    const tx = db.prepare('SELECT * FROM credit_card_transactions WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!tx) return res.status(404).json({ error: 'Transaction not found' });

    const transaction = db.transaction(() => {
      db.prepare('DELETE FROM credit_card_transactions WHERE id = ?').run(req.params.id);
      
      if (tx.type === 'payment') {
        // Reversing a payment: increase outstanding and increase account balance
        db.prepare('UPDATE credit_cards SET outstanding = outstanding + ? WHERE id = ?').run(tx.amount, tx.card_id);
        if (tx.account_id) {
          db.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').run(tx.amount, tx.account_id);
        }
      } else {
        // Reversing a purchase: decrease outstanding
        db.prepare('UPDATE credit_cards SET outstanding = outstanding - ? WHERE id = ?').run(tx.amount, tx.card_id);
      }
    });
    transaction();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Contacts
app.get('/api/contacts', authenticateToken, (req, res) => {
  const contacts = db.prepare('SELECT * FROM contacts WHERE user_id = ?').all(req.user.id);
  res.json(contacts);
});

app.get('/api/contacts/export/vcf', authenticateToken, (req, res) => {
  try {
    const contacts = db.prepare('SELECT * FROM contacts WHERE user_id = ?').all(req.user.id);
    let vcf = '';
    contacts.forEach(c => {
      vcf += 'BEGIN:VCARD\n';
      vcf += 'VERSION:3.0\n';
      vcf += `FN:${c.name}\n`;
      if (c.phone) vcf += `TEL;TYPE=CELL:${c.phone}\n`;
      if (c.address) vcf += `EMAIL:${c.address}\n`;
      if (c.note) vcf += `NOTE:${c.note}\n`;
      vcf += 'END:VCARD\n';
    });
    res.setHeader('Content-Type', 'text/vcard');
    res.setHeader('Content-Disposition', 'attachment; filename="contacts.vcf"');
    res.send(vcf);
  } catch (err) {
    console.error('VCF Export failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/contacts/import/vcf', authenticateToken, upload.single('vcf'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  try {
    const content = fs.readFileSync(req.file.path, 'utf-8');
    fs.unlinkSync(req.file.path);
    
    const vcards = content.split('BEGIN:VCARD');
    let count = 0;
    
    const insert = db.prepare('INSERT INTO contacts (user_id, name, phone, address, note) VALUES (?, ?, ?, ?, ?)');
    
    const transaction = db.transaction((cards) => {
      cards.forEach(card => {
        if (!card.trim()) return;
        const nameMatch = card.match(/FN:(.*)/);
        const telMatch = card.match(/TEL.*:(.*)/);
        const emailMatch = card.match(/EMAIL:(.*)/);
        const noteMatch = card.match(/NOTE:(.*)/);
        
        const name = nameMatch ? nameMatch[1].trim() : 'Unnamed';
        const phone = telMatch ? telMatch[1].trim() : '';
        const email = emailMatch ? emailMatch[1].trim() : '';
        const note = noteMatch ? noteMatch[1].trim() : '';
        
        insert.run(req.user.id, name, phone, email, note);
        count++;
      });
    });
    
    transaction(vcards);
    res.json({ success: true, count });
  } catch (err) {
    console.error('VCF Import failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/contacts', authenticateToken, upload.single('photo'), (req, res) => {
  const { name, phone, email, note } = req.body;
  const photo = req.file ? req.file.filename : null;
  db.prepare('INSERT INTO contacts (user_id, name, phone, address, note, photo) VALUES (?, ?, ?, ?, ?, ?)').run(req.user.id, name, phone, email, note, photo);
  res.json({ success: true });
});

app.delete('/api/contacts/:id', authenticateToken, (req, res) => {
  db.prepare('DELETE FROM contacts WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  res.json({ success: true });
});

// Notifications
app.get('/api/notifications', authenticateToken, (req, res) => {
  const notifications = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 20').all(req.user.id);
  res.json(notifications);
});

app.post('/api/notifications/read', authenticateToken, (req, res) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.user.id);
  res.json({ success: true });
});

// Settings
app.get('/api/settings', authenticateToken, (req, res) => {
  const settings = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(req.user.id);
  res.json(settings || { theme: 'dark' });
});

app.post('/api/settings', authenticateToken, (req, res) => {
  const { theme, background_image } = req.body;
  db.prepare('UPDATE user_settings SET theme = ?, background_image = ? WHERE user_id = ?').run(theme, background_image, req.user.id);
  res.json({ success: true });
});

// Admin Panel
app.get('/api/admin/users', authenticateToken, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
  const users = db.prepare('SELECT id, username, role, full_name, created_at FROM users').all();
  res.json(users);
});

app.delete('/api/admin/users/:id', authenticateToken, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
  if (parseInt(req.params.id) === req.user.id) return res.status(400).json({ error: 'Cannot delete yourself' });
  
  try {
    const transaction = db.transaction(() => {
      db.prepare('DELETE FROM user_settings WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM login_history WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM income WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM expenses WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM accounts WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM credit_cards WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM credit_card_transactions WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM contacts WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
    });
    transaction();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users', authenticateToken, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
  const { username, password, full_name, role } = req.body;
  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const result = db.prepare('INSERT INTO users (username, password, full_name, role) VALUES (?, ?, ?, ?)').run(
      username, hashedPassword, full_name, role || 'user'
    );
    db.prepare('INSERT INTO user_settings (user_id) VALUES (?)').run(result.lastInsertRowid);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: 'Username already exists' });
  }
});

app.get('/api/admin/stats', authenticateToken, (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
  try {
    const totalUsers = db.prepare('SELECT COUNT(*) as count FROM users').get().count;
    const incomeCount = db.prepare('SELECT COUNT(*) as count FROM income').get().count;
    const expenseCount = db.prepare('SELECT COUNT(*) as count FROM expenses').get().count;
    const totalTransactions = incomeCount + expenseCount;
    res.json({ totalUsers, totalTransactions });
  } catch (err) {
    console.error('Error fetching admin stats:', err);
    res.status(500).json({ error: err.message });
  }
});

// Export PDF
app.get('/api/export/pdf', authenticateToken, (req, res) => {
  try {
    const doc = new PDFDocument({ margin: 30 });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => {
      const result = Buffer.concat(chunks);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'attachment; filename=finance_report.pdf');
      res.send(result);
    });

    const user = db.prepare('SELECT full_name FROM users WHERE id = ?').get(req.user.id);
    const now = new Date();
    const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
    const bst = new Date(utc + (3600000 * 6)); // UTC+6
    
    const datePart = bst.toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' }).replace(/ /g, '-');
    const timePart = bst.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
    const reportDate = `${datePart}, ${timePart}`;

    doc.fontSize(20).text('JHF Finance Zone Detailed Report', { align: 'center' });
    doc.fontSize(10).text(`Generated for: ${user ? user.full_name : 'User'}`, { align: 'center' });
    doc.text(`Date: ${reportDate}`, { align: 'center' });
    doc.moveDown(2);
    
    const stats = db.prepare(`
      SELECT 
        (SELECT SUM(balance) FROM accounts WHERE user_id = ?) as totalBalance,
        (SELECT SUM(amount) FROM income WHERE user_id = ?) as totalIncome,
        (SELECT SUM(amount) FROM expenses WHERE user_id = ?) as totalExpense,
        (SELECT SUM(outstanding) FROM credit_cards WHERE user_id = ?) as creditOutstanding
    `).get(req.user.id, req.user.id, req.user.id, req.user.id);

    doc.fontSize(14).text('Financial Summary', { underline: true });
    doc.fontSize(10).text(`Total Balance: ${formatCurrency(stats.totalBalance || 0)}`);
    doc.text(`Total Income: ${formatCurrency(stats.totalIncome || 0)}`);
    doc.text(`Total Expense: ${formatCurrency(stats.totalExpense || 0)}`);
    doc.text(`Credit Card Outstanding: ${formatCurrency(stats.creditOutstanding || 0)}`);
    doc.moveDown();

    // Helper for table headers
    const drawTableRow = (y, c1, c2, c3, c4) => {
      doc.fontSize(9);
      doc.text(c1, 50, y, { width: 80 });
      doc.text(c2, 140, y, { width: 150 });
      doc.text(c3, 300, y, { width: 100 });
      doc.text(c4, 410, y, { width: 100, align: 'right' });
    };

    const drawTableLine = (y) => {
      doc.moveTo(50, y).lineTo(550, y).stroke();
    };

    let currentY = doc.y;

    doc.fontSize(14).text('Income History', { underline: true });
    doc.moveDown();
    currentY = doc.y;
    drawTableRow(currentY, 'Date', 'Source', 'Type', 'Amount');
    currentY += 15;
    drawTableLine(currentY);
    currentY += 5;

    const income = db.prepare('SELECT * FROM income WHERE user_id = ? ORDER BY date DESC LIMIT 30').all(req.user.id);
    income.forEach(i => {
      if (currentY > 700) { doc.addPage(); currentY = 50; }
      drawTableRow(currentY, i.date, i.source, i.type, formatCurrency(i.amount));
      currentY += 15;
    });

    doc.moveDown(2);
    currentY = doc.y;
    if (currentY > 650) { doc.addPage(); currentY = 50; }

    doc.fontSize(14).text('Expense History', { underline: true });
    doc.moveDown();
    currentY = doc.y;
    drawTableRow(currentY, 'Date', 'Category', 'Type', 'Amount');
    currentY += 15;
    drawTableLine(currentY);
    currentY += 5;

    const expenses = db.prepare('SELECT * FROM expenses WHERE user_id = ? ORDER BY date DESC LIMIT 30').all(req.user.id);
    expenses.forEach(e => {
      if (currentY > 700) { doc.addPage(); currentY = 50; }
      drawTableRow(currentY, e.date, e.category, e.type, formatCurrency(e.amount));
      currentY += 15;
    });

    doc.end();
  } catch (err) {
    console.error('PDF Export Error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to generate PDF' });
    }
  }
});

const ExcelJS = require('exceljs');

// Export Excel
app.get('/api/export/excel', authenticateToken, async (req, res) => {
  try {
    const user = db.prepare('SELECT full_name FROM users WHERE id = ?').get(req.user.id);
    const income = db.prepare('SELECT date, source, amount, type, note FROM income WHERE user_id = ?').all(req.user.id);
    const expenses = db.prepare('SELECT date, category, amount, type, note FROM expenses WHERE user_id = ?').all(req.user.id);
    const cards = db.prepare('SELECT card_name, bank_name, credit_limit, outstanding FROM credit_cards WHERE user_id = ?').all(req.user.id);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'JHF Finance Zone';
    workbook.lastModifiedBy = 'JHF Finance Zone';
    workbook.created = new Date();
    workbook.modified = new Date();

    // Helper for styling headers
    const styleHeader = (sheet) => {
      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF10B981' } };
      sheet.getRow(1).alignment = { vertical: 'middle', horizontal: 'center' };
      sheet.columns.forEach(column => {
        column.width = 20;
        column.alignment = { vertical: 'middle', horizontal: 'left' };
      });
    };

    // Summary Sheet
    const summarySheet = workbook.addWorksheet('Summary');
    summarySheet.columns = [
      { header: 'Report Property', key: 'prop' },
      { header: 'Value', key: 'val' }
    ];
    summarySheet.addRows([
      { prop: 'Report For', val: user ? user.full_name : 'User' },
      { prop: 'Generated At', val: new Date().toLocaleString() },
      { prop: 'Total Income Records', val: income.length },
      { prop: 'Total Expense Records', val: expenses.length },
      { prop: 'Credit Cards Managed', val: cards.length }
    ]);
    styleHeader(summarySheet);

    // Income Sheet
    const incomeSheet = workbook.addWorksheet('Income');
    incomeSheet.columns = [
      { header: 'Date', key: 'date' },
      { header: 'Source', key: 'source' },
      { header: 'Amount', key: 'amount' },
      { header: 'Type', key: 'type' },
      { header: 'Note', key: 'note' }
    ];
    incomeSheet.addRows(income);
    styleHeader(incomeSheet);
    incomeSheet.getColumn('amount').numFmt = '#,##0.00 "TK"';

    // Expenses Sheet
    const expenseSheet = workbook.addWorksheet('Expenses');
    expenseSheet.columns = [
      { header: 'Date', key: 'date' },
      { header: 'Category', key: 'category' },
      { header: 'Amount', key: 'amount' },
      { header: 'Type', key: 'type' },
      { header: 'Note', key: 'note' }
    ];
    expenseSheet.addRows(expenses);
    styleHeader(expenseSheet);
    expenseSheet.getColumn('amount').numFmt = '#,##0.00 "TK"';

    // Credit Cards Sheet
    const cardSheet = workbook.addWorksheet('Credit Cards');
    cardSheet.columns = [
      { header: 'Card Name', key: 'card_name' },
      { header: 'Bank Name', key: 'bank_name' },
      { header: 'Credit Limit', key: 'credit_limit' },
      { header: 'Outstanding', key: 'outstanding' }
    ];
    cardSheet.addRows(cards);
    styleHeader(cardSheet);
    cardSheet.getColumn('credit_limit').numFmt = '#,##0.00 "TK"';
    cardSheet.getColumn('outstanding').numFmt = '#,##0.00 "TK"';

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=JHF_Finance_Report.xlsx');

    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('Excel Export Error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to generate Excel' });
    }
  }
});

// Daily Stats for Charts
app.get('/api/reports/daily', authenticateToken, (req, res) => {
  try {
    const dailyIncome = db.prepare(`
      SELECT date, SUM(amount) as total 
      FROM income 
      WHERE user_id = ? 
      GROUP BY date 
      ORDER BY date DESC 
      LIMIT 30
    `).all(req.user.id);

    const dailyExpense = db.prepare(`
      SELECT date, SUM(amount) as total 
      FROM expenses 
      WHERE user_id = ? 
      GROUP BY date 
      ORDER BY date DESC 
      LIMIT 30
    `).all(req.user.id);

    const dailyPayments = db.prepare(`
      SELECT date, SUM(amount) as total 
      FROM credit_card_transactions 
      WHERE user_id = ? AND type = 'payment'
      GROUP BY date 
      ORDER BY date DESC 
      LIMIT 30
    `).all(req.user.id);

    res.json({ dailyIncome, dailyExpense, dailyPayments });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Category Breakdown for Pie Chart
app.get('/api/reports/categories', authenticateToken, (req, res) => {
  try {
    const categories = db.prepare(`
      SELECT category as name, SUM(amount) as value 
      FROM expenses 
      WHERE user_id = ? 
      GROUP BY category
    `).all(req.user.id);
    res.json(categories);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Backup & Restore
app.get('/api/backup/download', authenticateToken, (req, res) => {
  res.download('finance.db', 'finance_backup.db');
});

app.post('/api/backup/restore', authenticateToken, upload.single('backup'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  try {
    console.log('Restoring database from:', req.file.path);
    if (db) {
      try {
        db.close();
      } catch (e) {
        console.error('Error closing database before restore:', e);
      }
    }
    fs.copyFileSync(req.file.path, 'finance.db');
    fs.unlinkSync(req.file.path);
    initDatabase();
    res.json({ success: true });
  } catch (err) {
    console.error('Restore failed:', err);
    res.status(500).json({ error: 'Restore failed: ' + err.message });
    initDatabase(); // Try to recover connection
  }
});

// Serve HTML Files
const serveHTML = (file) => (req, res) => res.sendFile(path.join(__dirname, file));

app.get('/', (req, res) => res.redirect('/dashboard'));
app.get('/login', serveHTML('login.html'));
app.get('/dashboard', (req, res) => {
  if (!req.cookies.token) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'dashboard.html'));
});
app.get('/income', (req, res) => {
  if (!req.cookies.token) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'income.html'));
});
app.get('/expense', (req, res) => {
  if (!req.cookies.token) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'expense.html'));
});
app.get('/accounts', (req, res) => {
  if (!req.cookies.token) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'accounts.html'));
});
app.get('/credit-cards', (req, res) => {
  if (!req.cookies.token) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'credit-cards.html'));
});
app.get('/contacts', (req, res) => {
  if (!req.cookies.token) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'contacts.html'));
});
app.get('/report', (req, res) => {
  if (!req.cookies.token) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'report.html'));
});
app.get('/backup', (req, res) => {
  if (!req.cookies.token) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'backup.html'));
});
app.get('/profile', (req, res) => {
  if (!req.cookies.token) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'profile.html'));
});
app.get('/admin', (req, res) => {
  if (!req.cookies.token) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});
