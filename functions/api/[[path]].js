export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, '');
  const method = request.method;

  const json = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });

  try {
    // 1. 拉取全量初始数据
    if (path === '/init' && method === 'GET') {
      const state = await env.DB.prepare('SELECT * FROM app_state WHERE id = 1').first();
      const { results: prizes } = await env.DB.prepare('SELECT * FROM gacha_prizes ORDER BY id ASC').all();
      const { results: shopItems } = await env.DB.prepare('SELECT * FROM shop_items ORDER BY id ASC').all();
      const { results: coupons } = await env.DB.prepare('SELECT * FROM coupons ORDER BY id DESC').all();
      const { results: movies } = await env.DB.prepare('SELECT * FROM movies ORDER BY id DESC').all();

      return json({
        points: state?.points ?? 100,
        last_gacha_date: state?.last_gacha_date ?? '',
        prizes,
        shopItems,
        coupons,
        movies
      });
    }

    // 2. 执行扭蛋抽奖（加权随机 + 写卡包 + 加积分 + 记录日期）
    if (path === '/gacha/roll' && method === 'POST') {
      const { results: prizes } = await env.DB.prepare('SELECT * FROM gacha_prizes').all();
      if (!prizes.length) return json({ error: '奖池为空' }, 400);

      const totalWeight = prizes.reduce((sum, p) => sum + Number(p.weight), 0);
      let r = Math.random() * totalWeight;
      let picked = prizes[0];
      for (const p of prizes) {
        if (r < p.weight) { picked = p; break; }
        r -= p.weight;
      }

      const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().split('T')[0];
      const isPunish = picked.kind === 'punishment';
      const sourceText = isPunish ? '扭蛋惩罚（仅 👦 可使用）' : '扭蛋获得';

      await env.DB.batch([
        env.DB.prepare('UPDATE app_state SET points = points + ?, last_gacha_date = ? WHERE id = 1')
          .bind(Number(picked.points) || 0, today),
        env.DB.prepare('INSERT INTO coupons (kind, name, source, used) VALUES (?, ?, ?, 0)')
          .bind(picked.kind || 'reward', picked.name, sourceText)
      ]);

      return json({ ok: true, prize: picked });
    }

    // 测试重置今日抽奖次数
    if (path === '/gacha/reset' && method === 'POST') {
      await env.DB.prepare("UPDATE app_state SET last_gacha_date = '' WHERE id = 1").run();
      return json({ ok: true });
    }

    // 3. 核销卡包卡券（惩罚券校验暗号）
    if (path === '/coupons/use' && method === 'POST') {
      const { id, passcode } = await request.json();
      const coupon = await env.DB.prepare('SELECT * FROM coupons WHERE id = ?').bind(id).first();
      if (!coupon) return json({ error: '卡券不存在' }, 404);

      const adminCode = env.ADMIN_PASSCODE || '520';
      if (coupon.kind === 'punishment' && passcode !== adminCode) {
        return json({ error: '暗号错误，无权核销惩罚券' }, 403);
      }

      await env.DB.prepare('UPDATE coupons SET used = 1 WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }

    // 4. 兑换商城商品
    if (path === '/shop/redeem' && method === 'POST') {
      const { itemId } = await request.json();
      const state = await env.DB.prepare('SELECT points FROM app_state WHERE id = 1').first();
      const item = await env.DB.prepare('SELECT * FROM shop_items WHERE id = ?').bind(itemId).first();
      if (!item) return json({ error: '商品不存在' }, 404);
      if ((state?.points ?? 0) < item.cost) return json({ error: '心动积分不足' }, 400);

      const fullName = `${item.icon || '🎁'} ${item.name}`; await env.DB.batch([ env.DB.prepare('UPDATE app_state SET points = points - ? WHERE id = 1').bind(item.cost), env.DB.prepare('INSERT INTO coupons (kind, name, source, used) VALUES (?, ?, ?, 0)') .bind('reward', fullName, '商城兑换') ]); return json({ ok: true, fullName, cost: item.cost }); }  // 5. 上传海报/票根到 R2 存储桶 if (path === '/upload' && method === 'POST') { const formData = await request.formData(); const file = formData.get('file'); if (!file) return json({ error: '未选择文件' }, 400);  const ext = (file.name.split('.').pop() \vert{}\vert{} 'jpg').toLowerCase(); const key = `movies/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
      await env.BUCKET.put(key, file.stream(), {
        httpMetadata: { contentType: file.type || 'image/jpeg' }
      });

      const publicBase = (env.R2_PUBLIC_URL || '').replace(/\/$/, '');
      return json({ ok: true, url: `${publicBase}/${key}` });
    }

    // 6. 观影墙：新增影视剧
    if (path === '/movies' && method === 'POST') {
      const body = await request.json();
      const { title, status, watch_date, poster_url, added_by, rating, review } = body;
      const boy_rating = added_by === 'boy' ? rating : 0;
      const boy_review = added_by === 'boy' ? review : '';
      const girl_rating = added_by === 'girl' ? rating : 0;
      const girl_review = added_by === 'girl' ? review : '';

      await env.DB.prepare(
        `INSERT INTO movies (title, status, watch_date, poster_url, added_by, boy_rating, boy_review, girl_rating, girl_review)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(title, status, watch_date || '', poster_url || '', added_by, boy_rating, boy_review, girl_rating, girl_review).run();

      return json({ ok: true });
    }

    // 7. 观影墙：打卡已看或更新单方影评
    if (path === '/movies/update' && method === 'POST') {
      const { id, action, role, rating, review, watch_date } = await request.json();
      if (action === 'mark_watched') {
        await env.DB.prepare("UPDATE movies SET status = 'watched', watch_date = ? WHERE id = ?")
          .bind(watch_date, id).run();
      } else if (role === 'boy') {
        await env.DB.prepare('UPDATE movies SET boy_rating = ?, boy_review = ? WHERE id = ?')
          .bind(rating, review, id).run();
      } else {
        await env.DB.prepare('UPDATE movies SET girl_rating = ?, girl_review = ? WHERE id = ?')
          .bind(rating, review, id).run();
      }
      return json({ ok: true });
    }

    // 8. 观影墙：删除记录
    if (path === '/movies/delete' && method === 'POST') {
      const { id } = await request.json();
      await env.DB.prepare('DELETE FROM movies WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }

    // 9. 管理员后台操作（校验暗号）
    if (path.startsWith('/admin/') && method === 'POST') {
      const body = await request.json();
      const adminCode = env.ADMIN_PASSCODE || '520';
      if (body.passcode !== adminCode) return json({ error: '管理员暗号错误' }, 403);

      if (path === '/admin/verify') return json({ ok: true });

      if (path === '/admin/prize/add') {
        await env.DB.prepare('INSERT INTO gacha_prizes (kind, name, points, weight) VALUES (?, ?, ?, ?)')
          .bind(body.kind, body.name, body.points, body.weight).run();
      } else if (path === '/admin/prize/update') {
        await env.DB.prepare('UPDATE gacha_prizes SET kind = ?, points = ?, weight = ? WHERE id = ?')
          .bind(body.kind, body.points, body.weight, body.id).run();
      } else if (path === '/admin/prize/delete') {
        await env.DB.prepare('DELETE FROM gacha_prizes WHERE id = ?').bind(body.id).run();
      } else if (path === '/admin/shop/add') {
        await env.DB.prepare('INSERT INTO shop_items (icon, name, desc, cost) VALUES (?, ?, ?, ?)')
          .bind(body.icon, body.name, body.desc, body.cost).run();
      } else if (path === '/admin/shop/update') {
        await env.DB.prepare('UPDATE shop_items SET cost = ? WHERE id = ?').bind(body.cost, body.id).run();
      } else if (path === '/admin/shop/delete') {
        await env.DB.prepare('DELETE FROM shop_items WHERE id = ?').bind(body.id).run();
      }
      return json({ ok: true });
    }

    return json({ error: 'Not Found' }, 404);
  } catch (err) {
    return json({ error: err.message }, 500);
  }
}