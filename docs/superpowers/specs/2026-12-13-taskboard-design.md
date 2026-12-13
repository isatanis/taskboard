# Taskboard — Tasarım Spec'i

- **Tarih:** 13 Aralık 2026
- **Durum:** Tasarım onaylandı, spec incelemesi bekleniyor
- **Kapsam:** Kişisel kullanım için self-hosted (Coolify) issue tracker + MCP sunucusu

## 1. Özet

Birden fazla dağınık repo/project için tek merkezden task yönetimi. Her issue'ya bir veya
birden fazla repo bağlanabilir. Issue'lar web UI'dan (mobil öncelikli) oluşturulabilir ve
AI agent'lar (Cursor / Claude Code) uzak MCP endpoint'i üzerinden aynı issue'ları okuyup
güncelleyebilir. Kod, agent'ın makinesindeki local repolarda yazılır; sunucu asla clone
yapmaz veya kod yazmaz — repoları yalnızca isim/context olarak bilir.

GitHub App entegrasyonu repoları GitHub kimliğiyle kaydeder ve Linear'daki gibi PR
bağlama + durum senkronu sağlar.

## 2. Kilitli kararlar

| Konu | Karar |
|---|---|
| Mimari | Self-hosted, Coolify'da tek `app` container + Postgres |
| Kullanıcı | Tek kullanıcı (kişisel). Kayıt yok; ilk kurulumda tek hesap |
| Repo modeli | Global repo kayıtları; issue↔repo çoktan çoğa; projede varsayılan repolar |
| Repo→klasör eşleşmesi | İsim + opsiyonel `folder_hint` alanı; MCP agent'a döner, sunucu dosyaya dokunmaz |
| Auth | Uygulama içi email+şifre login (Argon2id, session cookie) + ayrı MCP bearer token |
| GitHub | GitHub App: repo seçici + `pull_request` webhook senkronu MVP'de |
| Kod yazma yeri | Agent'ın makinesinde Cursor / Claude Code (local repolar) |
| MCP transport | Streamable HTTP (`/mcp`), bearer token korumalı, stateless |

Bilerek kapsam dışı: çoklu kullanıcı/izinler, GitHub Issues çift yönlü senkron,
sunucuda repo clone etme, otomatik (headless) agent runner, push bildirimi.

## 3. Mimari

```
Mobil/masaüstü tarayıcı ─┐
Cursor (mcp.json) ───────┼─ HTTPS ─→ app container ─→ Postgres
Claude Code (.mcp.json) ─┘            │
                                      └─ GitHub API (App installation token)
GitHub webhook ─────────────────────→ POST /webhooks/github
```

- **Stack:** TypeScript, Node 22, **Hono** sunucusu + **Vite/React SPA** (aynı proses,
  statik dosyalar Hono'dan servis edilir), **Drizzle ORM** + **Postgres**.
- **Service katmanı:** İş mantığı tek katmanda; REST (`/api/v1/*`) ve MCP araçları
  aynı servisleri çağırır. UI'da yapılabilen her şey MCP'den de yapılabilir.
- **Tek container:** Build edilmiş SPA + API + MCP aynı Docker image'da. Coolify compose:
  `app` (domain + TLS Coolify'da) + `db` (`postgres:16-alpine`, volume `pgdata`, port dışa kapalı).
- Migrations uygulama açılışında idempotent çalışır. `GET /healthz` sağlık kontrolü.
- Next.js bilinçli olarak seçilmedi: SSR gerekmiyor (login arkasında kişisel uygulama),
  MCP SDK'sının HTTP transport'u bağımsız sunucuda en sorunsuz çalışıyor, image hafif.

## 4. Veri modeli

- `users` — tek satır: email, `password_hash` (Argon2id).
- `sessions` — opaque token hash'i, son kullanım, expiry (30 gün).
- `api_tokens` — MCP token'ları: isim, `token_hash` (SHA-256), son kullanım, iptal zamanı.
  Düz token yalnızca üretim anında bir kez gösterilir.
- `projects` — name, slug, açıklama, `key_prefix` (2–5 uppercase harf, projeler arası unique;
  örn. `IS`), `issue_counter` (atomik artan sayaç), `on_pr_merged` ayarı (`none` | `review` | `done`, varsayılan `review`).
- `repositories` — name/slug, `git_url?`, `folder_hint?` (klasör adı veya path şablonu),
  `default_branch`, açıklama/stack notu (markdown), `github_repo_id?`, `github_full_name?`
  (`owner/name`), `github_installation_id?`. GitHub'suz manual kayıt da desteklenir.
- `project_repositories` — projenin varsayılan repoları (project_id, repository_id).
- `issues` — project_id, key (`{PREFIX}-{n}`, proje içinde unique), title,
  `description_md`, `acceptance_criteria_md?`, status, priority, label'lar (text array),
  `assignee_kind` (`unassigned` | `user` | `agent`), timestamps.
  Status enum: `backlog | todo | in_progress | review | done | cancelled`.
  Priority enum: `urgent | high | medium | low | none`.
- `issue_repositories` — issue↔repo bağı (issue_id, repository_id).
- `pull_requests` — repository_id, number (manual URL linklerinde nullable), title, url,
  state (`open | merged | closed`), branch, author login. Unique: (repository_id, number).
- `issue_pull_requests` — issue↔PR bağı (issue_id, pull_request_id), unique ikili.
- `comments` — issue_id, `author_kind` (`user` | `agent` | `github`), `body_md`.
- `activities` — issue_id, kind (`created | status_changed | repo_linked | pr_linked | pr_merged`),
  payload (jsonb), timestamps. UI timeline'da yorumlarla birleşir.

## 5. GitHub App entegrasyonu

- **Permissions (minimal):** Metadata (read), Pull requests (read). Webhook: `pull_request`.
- **Repo kaydı:** UI'da "GitHub'dan ekle" → App installation'ın repoları listelenir,
  seçilenler `full_name`, URL, default branch ile kaydedilir. Installation token'ı yalnızca
  sunucu tarafında, App JWT → installation token akışıyla üretilir; private key ve webhook
  secret Coolify env'inde durur, agent'a/tarayıcıya asla gitmez.
- **PR bağlama yolları:**
  1. *Dal adı:* `{KEY}-{slug}` deseni (örn. `IS-15-fix-auth`) — webhook dal adından bağlar.
  2. *PR açıklaması/başlığı:* issue key'i geçiyorsa bağlar (regex `\b{PREFIX}-\d+\b`, case-insensitive).
  3. *Manuel:* UI'dan PR URL'si yapıştırılır; repo GitHub'a bağlıysa sunucu API'den doğrular.
  4. *Agent:* `link_pull_request` aracı — PR açar açmaz bağlar (webhook gecikmesi beklenmez).
- **Webhook işleme:** `X-Hub-Signature-256` HMAC doğrulaması zorunlu. Olaylar:
  `opened`/`reopened`/`synchronize` → PR upsert + bağlama; `closed` + `merged=true` →
  state `merged`, `pr_merged` aktivitesi, proje ayarı gereği issue durumu `review`
  (varsayılan) veya `done` olarak güncellenir (`done`/`cancelled` issue'lara dokunulmaz).
  Tekrar teslimlerde idempotency: PR upsert + (issue, PR) unique bağı sayesinde tekrar kaydı oluşmaz.
- **Sınır:** GitHub Issues senkronu yok. PR CI/check durumu MVP dışı (faz 2).

## 6. MCP sunucusu

- **Endpoint:** `POST/GET /mcp`, Streamable HTTP (stateless), `Authorization: Bearer <token>` zorunlu.
  Token yoksa/geçersizse 401. Tüm araç girdileri zod şemasıyla doğrulanır; hatalar agent'ın
  düzeltip tekrar deneyebileceği yapılandırılmış mesajlar döner.
- **Araçlar:**

  | Grup | Araçlar |
  |---|---|
  | Projeler | `list_projects`, `create_project` |
  | Repolar | `list_repositories`, `register_repository`, `update_repository` |
  | Issue'lar | `create_issue`, `list_issues`, `get_issue`, `update_issue`, `add_comment`, `claim_issue`, `complete_issue` |
  | PR | `link_pull_request` |

  `create_issue`: project, title, description, acceptance criteria, `repository_ids[]`,
  label/priority. `list_issues`: project/status/repo/assignee filtreleri + arama.
  `complete_issue`: özet + PR URL'leri; custom tamamlanmış notu yorum olarak da ekler.
- ⭐ **`get_issue_context(issue_key)`** — agent'ın ana aracı, tek dönüşte:
  issue (key, title, description, acceptance criteria, status, priority) +
  repositories (name, `github_full_name?`, `folder_hint?`, default branch) +
  linked pull requests (state, url, branch) + son yorumlar +
  **talimat bloğu:** *"Yalnızca listelenen repolara dokun. Her repoda `{KEY}-<slug>` dalı aç.
  PR açıklamasında key'i belirt. Testleri koş. İlerlemeyi `add_comment` ile yaz;
  bitince `complete_issue`'u PR linkleriyle çağır. `folder_hint` yoksa workspace'te
  repo slug'ı ile aynı isimli klasörü bul; bulamazsan kullanıcıya sor."*
- Aynı içerik MCP **Prompt**'u (`work_on_issue`) olarak da sunulur.
- **İstemci config'i:** Cursor `mcp.json` ve Claude Code `.mcp.json` içinde uzak HTTP
  sunucu tanımı (url + header). Token makinedeki config dosyasında durur; repoya
  commit'lenmemesi gerektiği kurulum notunda belirtilir.

## 7. UI

Mobil öncelikli responsive SPA. Sayfalar: `/login`, `/setup` (yalnızca ilk kurulumda),
`/issues`, `/projects`, `/repositories`, `/settings`.

- **Mobil:** proje çipleri, filtrenebilir (proje/durum/"agent'ta olanlar"/arama) issue kart
  listesi — key, başlık, durum, öncelik, repo çipleri, agent etiketi. Detayda markdown
  okuma, büyük dokunmatik durum değiştirme, repo ekle/çıkar, yorum yazma, PR çipleri
  (duruma göre renkli, dokununca GitHub'da açılır). Her sayfada hızlı oluşturma butonu.
- **Masaüstü:** aynı liste + durum kolonlarıyla sürükle-bırak kanban board;
  `Cmd/Ctrl+K` hızlı issue oluşturma.
- **Repolar sayfası:** "GitHub'dan ekle" akışı + manuel repo ekleme, `folder_hint` düzenleme.
- **Ayarlar:** MCP token üret/iptal, GitHub App bağlantı durumu, proje bazlı
  `on_pr_merged` ayarı, şifre değiştirme.

## 8. Auth ve güvenlik

- Tek kullanıcı; ilk kurulum endpoint'i (`/setup`) kullanıcı varken kapalıdır (404).
- Şifre Argon2id ile hash'lenir, minimum 12 karakter.
- Oturum: opaque token, DB'de hash'li; cookie `httpOnly; Secure; SameSite=Lax; Path=/`.
- CSRF: SameSite + mutasyonlarda double-submit CSRF token header'ı.
- Login rate-limit (IP+email, örn. 15 dakikada 5 deneme), güvenlik header'ları (Hono secureHeaders).
- MCP token'ı oturumdan bağımsızdır: sızarsa yalnızca token iptal edilir, hesap etkilenmez.
  DB'de SHA-256 hash saklanır; token `tb_` öneki + 32 byte rastgele.
- Secret'lar (SESSION_SECRET, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET,
  DATABASE_URL) Coolify env'inde; repoda yalnızca `.env.example` (değersiz şablon).
- TLS Coolify (Let's Encrypt) üzerinden. Ek ücretli servis yok.

## 9. Uçtan uca agent akışı (multi-repo örnek)

1. Kullanıcı UI'dan proje + repoları kaydeder (`api` GitHub'dan, `web` manual + hint ile).
2. Issue oluşturulur (`IS-15`), iki repo bağlanır — UI'dan veya agent `create_issue` ile.
3. Kullanıcı Cursor/Claude Code'da *"IS-15 üzerinde çalış"* der; agent `claim_issue` çağırır
   (durum `in_progress`, atanan: agent).
4. Agent `get_issue_context` alır; hint'lere göre local klasörleri bulur, her birinde
   `IS-15-<slug>` dalında çalışır, testleri koşar.
5. Agent her repoda PR açıp `link_pull_request` çağırır; webhook da aynı PR'ları bağlar
   (idempotent). UI'da iki PR çipi görünür.
6. Agent `add_comment` + `complete_issue` ile bitirir. PR merge olunca webhook issue'yu
   varsayılan kurala göre `review` durumuna alır.

## 10. Fazlar

- **MVP:** Auth + MCP token, proje/repo/issue CRUD, GitHub repo seçici, MCP araçları +
  `work_on_issue` prompt'u, PR webhook senkronu (`on_pr_merged` kuralı), mobil
  liste+detay, masaüstü board, Coolify compose deploy.
- **Faz 2:** PR CI/check durumu çipleri, commit mesajından linkleme, PWA manifesti,
  JSON export/import, issue ilişkileri (örn. blocked-by), light tema.
- **Kapsam dışı:** yukarıda Bölüm 2'de listelenenler.

## 11. Test stratejisi

- **Unit:** issue key üretimi (sayaç + prefix), PR bağlama parser'ı (dal adı/açıklama),
  merge→durum kuralı, token/session hashleme.
- **Entegrasyon:** API + auth akışları, MCP araçları (SDK client ile bellek içi test),
  webhook imza doğrulama + idempotency (fixture payload'larla), GitHub API mock'lu repo seçici.
- **Deploy smoke:** Coolify'da build + migration + `/healthz` + login + MCP `tools/list`.

## 12. Deployment (Coolify)

- Tek repo, tek Dockerfile (multi-stage: web build + server build, tek Node runtime).
- Compose: `app` + `db`; yalnızca `app` domain'e açık. Env şablonu `.env.example`'da.
- Migration'lar açılışta çalışır. Postgres yedeği Coolify backup zamanlamasıyla (opsiyonel ayar).

## 13. Riskler ve notlar

- MCP token'ı agent makinelerindeki config dosyalarında düz durur — kişisel kullanımda
  kabul edilebilir risk; token iptali anında koruma sağlar. Config'lerin repoya girmemesi gerekir.
- `folder_hint` mutlak path içerebilir; bu bilgi yalnızca token'lı MCP çağrısıyla agent'a döner.
- GitHub App yalnızca kullanıcının kurduğu organization/account repolarını görür;
  kurulum kapsamı dışında kalan repolar manual kayıtla eklenir.
- Webhook teslimleri tekrarlanabilir; idempotency Bölüm 5'teki unique kısıtlarla sağlanır.
