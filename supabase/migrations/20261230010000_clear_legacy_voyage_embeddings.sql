-- Clear recent Voyage AI 512-d vectors so active articles are re-embedded in
-- the unified gemini-embedding-2 512-d vector space before cosine clustering.
update public.articles
set embedding = null
where briefing_date >= current_date - 2;
