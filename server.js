import express from 'express';
import multer from 'multer';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { Low } from 'lowdb';
import { JSONFile } from 'lowdb/node';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

// --- DB setup ---
const dbFile = path.join(__dirname, 'db', 'data.json');
if (!fs.existsSync(path.join(__dirname, 'db'))) fs.mkdirSync(path.join(__dirname, 'db'));
const adapter = new JSONFile(dbFile);
const db = new Low(adapter, { comics: [], chapters: [], pages: [], nextId: { comic: 1, chapter: 1, page: 1 } });
await db.read();
db.data ||= { comics: [], chapters: [], pages: [], nextId: { comic: 1, chapter: 1, page: 1 } };
await db.write();

// --- Uploads folder ---
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

// --- Multer storage ---
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(uploadsDir, file.fieldname === 'cover' ? 'covers' : 'pages');
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

app.use(cors());
app.use(express.json());

// Serve uploads and frontend
app.use('/uploads', express.static(uploadsDir));
app.use(express.static(path.join(__dirname, 'public')));

// =====================
//   COMICS API
// =====================

// GET all comics
app.get('/api/comics', (req, res) => {
  let comics = [...db.data.comics];
  const { genre, sort, limit, q } = req.query;

  if (genre && genre !== 'all') comics = comics.filter(c => c.genre === genre);
  if (q) comics = comics.filter(c => c.title.toLowerCase().includes(q.toLowerCase()) || (c.author||'').toLowerCase().includes(q.toLowerCase()));
  if (sort === 'views') comics.sort((a, b) => (b.views || 0) - (a.views || 0));
  else comics.sort((a, b) => b.id - a.id);
  if (limit) comics = comics.slice(0, parseInt(limit));

  // attach latest chapter number
  comics = comics.map(c => {
    const chapters = db.data.chapters.filter(ch => ch.comicId === c.id);
    const latest = chapters.sort((a, b) => b.number - a.number)[0];
    const updatedRecently = latest && (Date.now() - new Date(latest.createdAt).getTime() < 7 * 24 * 60 * 60 * 1000);
    return { ...c, latest_chapter: latest?.number, updated_recently: updatedRecently };
  });

  res.json(comics);
});

// GET single comic
app.get('/api/comics/:id', (req, res) => {
  const comic = db.data.comics.find(c => c.id === parseInt(req.params.id));
  if (!comic) return res.status(404).json({ error: 'Not found' });
  // increment views
  comic.views = (comic.views || 0) + 1;
  db.write();
  res.json(comic);
});

// POST create comic
app.post('/api/comics', upload.single('cover'), async (req, res) => {
  const { title, author, genre, type, status, description } = req.body;
  if (!title) return res.status(400).json({ error: 'Title required' });

  const comic = {
    id: db.data.nextId.comic++,
    title, author, genre, type, status, description,
    cover_image: req.file ? `uploads/covers/${req.file.filename}` : null,
    views: 0,
    createdAt: new Date().toISOString()
  };
  db.data.comics.push(comic);
  await db.write();
  res.json(comic);
});

// PUT edit comic
app.put('/api/comics/:id', upload.single('cover'), async (req, res) => {
  const id = parseInt(req.params.id);
  const comic = db.data.comics.find(c => c.id === id);
  if (!comic) return res.status(404).json({ error: 'Not found' });
  const { title, author, genre, type, status, description } = req.body;
  if (title) comic.title = title;
  if (author !== undefined) comic.author = author;
  if (genre) comic.genre = genre;
  if (type) comic.type = type;
  if (status) comic.status = status;
  if (description !== undefined) comic.description = description;
  if (req.file) {
    // delete old cover
    if (comic.cover_image) { const p = path.join(__dirname, comic.cover_image); if (fs.existsSync(p)) fs.unlinkSync(p); }
    comic.cover_image = `uploads/covers/${req.file.filename}`;
  }
  await db.write();
  res.json(comic);
});

// DELETE comic
app.delete('/api/comics/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const comic = db.data.comics.find(c => c.id === id);
  if (!comic) return res.status(404).json({ error: 'Not found' });

  // delete cover file
  if (comic.cover_image) {
    const p = path.join(__dirname, comic.cover_image);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  // delete chapters and pages
  const chapters = db.data.chapters.filter(ch => ch.comicId === id);
  for (const ch of chapters) {
    const pages = db.data.pages.filter(p => p.chapterId === ch.id);
    for (const pg of pages) {
      const p = path.join(__dirname, pg.image_path);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    db.data.pages = db.data.pages.filter(p => p.chapterId !== ch.id);
  }
  db.data.chapters = db.data.chapters.filter(ch => ch.comicId !== id);
  db.data.comics = db.data.comics.filter(c => c.id !== id);
  await db.write();
  res.json({ success: true });
});

// =====================
//   CHAPTERS API
// =====================

// GET chapters for a comic
app.get('/api/comics/:id/chapters', (req, res) => {
  const comicId = parseInt(req.params.id);
  const chapters = db.data.chapters
    .filter(ch => ch.comicId === comicId)
    .sort((a, b) => a.number - b.number)
    .filter(ch => !ch.releaseDate || new Date(ch.releaseDate) <= new Date())
    .map(ch => ({
      ...ch,
      page_count: db.data.pages.filter(p => p.chapterId === ch.id).length
    }));
  res.json(chapters);
});

// GET single chapter
app.get('/api/chapters/:id', (req, res) => {
  const chapter = db.data.chapters.find(c => c.id === parseInt(req.params.id));
  if (!chapter) return res.status(404).json({ error: 'Not found' });
  res.json(chapter);
});

// POST create chapter with pages
app.post('/api/comics/:id/chapters', upload.array('pages', 500), async (req, res) => {
  const comicId = parseInt(req.params.id);
  const comic = db.data.comics.find(c => c.id === comicId);
  if (!comic) return res.status(404).json({ error: 'Comic not found' });

  const { number, title, releaseDate } = req.body;
  if (!number) return res.status(400).json({ error: 'Chapter number required' });

  const chapter = {
    id: db.data.nextId.chapter++,
    comicId,
    number: parseInt(number),
    title: title || null,
    releaseDate: releaseDate || null,
    createdAt: new Date().toISOString()
  };
  db.data.chapters.push(chapter);

  // save pages in order
  if (req.files && req.files.length) {
    req.files.forEach((file, i) => {
      db.data.pages.push({
        id: db.data.nextId.page++,
        chapterId: chapter.id,
        page_number: i + 1,
        image_path: `uploads/pages/${file.filename}`
      });
    });
  }

  await db.write();
  res.json(chapter);
});

// DELETE chapter
app.delete('/api/chapters/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const pages = db.data.pages.filter(p => p.chapterId === id);
  for (const pg of pages) {
    const p = path.join(__dirname, pg.image_path);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  db.data.pages = db.data.pages.filter(p => p.chapterId !== id);
  db.data.chapters = db.data.chapters.filter(c => c.id !== id);
  await db.write();
  res.json({ success: true });
});

// =====================
//   PAGES API
// =====================

// GET pages for a chapter
app.get('/api/chapters/:id/pages', (req, res) => {
  const chapterId = parseInt(req.params.id);
  const pages = db.data.pages
    .filter(p => p.chapterId === chapterId)
    .sort((a, b) => a.page_number - b.page_number);
  res.json(pages);
});

// Search
app.get('/api/comics/search', (req, res) => {
  const q = (req.query.q || '').toLowerCase();
  const results = db.data.comics.filter(c =>
    c.title.toLowerCase().includes(q) || (c.author || '').toLowerCase().includes(q)
  );
  res.json(results);
});

// Catch-all: serve frontend
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n  InkRead running at http://localhost:${PORT}\n`);
});
