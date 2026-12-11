import sqlite3
import unittest
from conversation import related_chat_ids, recent_conversation, message_context


class ConversationTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.db.row_factory = sqlite3.Row
        self.db.executescript('''
          CREATE TABLE chats(id TEXT PRIMARY KEY,name TEXT,is_group INTEGER);
          CREATE TABLE messages(id TEXT PRIMARY KEY,chat_id TEXT,timestamp INTEGER,body TEXT,revoked INTEGER DEFAULT 0);
          CREATE INDEX messages_chat_time ON messages(chat_id,timestamp);
          CREATE TABLE media(message_id TEXT PRIMARY KEY,transcript TEXT,description TEXT,description_source TEXT,
                             status TEXT,pinned INTEGER,purged_at INTEGER);
        ''')
        self.db.executemany('INSERT INTO chats VALUES(?,?,0)', [('101@lid', 'Contacto'), ('202@lid', 'Otro')])
        self.db.executemany('INSERT INTO messages(id,chat_id,timestamp,body) VALUES(?,?,?,?)', [
            ('true_101@lid_A', '555@c.us', 100, 'Malas noticias con el tinte'),
            ('false_101@lid_B', '101@lid', 110, 'Pida mi vestido'),
            ('true_101@lid_C', '101@lid', 120, 'Voy por vos mañana'),
            ('false_202@lid_D', '999@c.us', 130, 'Otra conversación'),
        ])

    def tearDown(self):
        self.db.close()

    def test_related_identities_join_from_either_direction(self):
        expected = ['101@lid', '555@c.us']
        self.assertEqual(related_chat_ids(self.db, '101@lid'), expected)
        self.assertEqual(related_chat_ids(self.db, '555@c.us'), expected)

    def test_recent_preserves_missing_topic_and_order_without_other_contacts(self):
        result = recent_conversation(self.db, 'contacto')
        self.assertEqual(result['saved_messages_in_conversation'], 3)
        self.assertEqual([m['timestamp'] for m in result['messages']], [100, 110, 120])
        self.assertIn('tinte', result['messages'][0]['body'])
        self.assertIn('vestido', result['messages'][1]['body'])

    def test_context_crosses_identity_boundary(self):
        self.assertEqual(len(message_context(self.db, 'false_101@lid_B')['messages']), 3)

    def test_same_names_do_not_merge_and_ambiguity_is_explicit(self):
        self.db.execute('INSERT INTO chats VALUES(?,?,0)', ('303@lid', 'Contacto'))
        self.assertEqual(recent_conversation(self.db, 'Contacto')['error'], 'ambiguous_chat')
        self.assertNotIn('303@lid', related_chat_ids(self.db, '101@lid'))

    def test_revoked_reference_is_suppressed_and_missing_anchor_is_explicit(self):
        self.db.execute('INSERT INTO media VALUES(?,?,?,?,?,?,?)', ('true_101@lid_A', 'private', 'private', 'assistant', 'transcribed', 0, None))
        self.db.execute("UPDATE messages SET revoked=1,body='' WHERE id='true_101@lid_A'")
        item = recent_conversation(self.db, 'Contacto')['messages'][0]
        self.assertIsNone(item['transcript']); self.assertIsNone(item['description'])
        self.assertEqual(message_context(self.db, 'missing')['error'], 'message_missing')


if __name__ == '__main__':
    unittest.main()
