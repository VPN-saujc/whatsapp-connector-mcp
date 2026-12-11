import unittest
from check_public import inspect


class PublicationGuardTests(unittest.TestCase):
    def test_private_paths_and_binary_rejected(self):
        for name in ('.env','secrets.json','connector/auth/session/file.js','data/messages.sqlite','../escape.py'):
            self.assertTrue(inspect(name,b'example'))
        self.assertTrue(inspect('connector/example.js',b'\0binary'))

    def test_tokens_and_real_addresses_rejected_without_printing_values(self):
        for value in ('ghp_'+'a'*36, 'user'+'@'+'private-company.com', '192'+'.168.20.50'):
            self.assertTrue(inspect('README.md',value.encode()))

    def test_reserved_examples_and_source_allowed(self):
        self.assertEqual(inspect('.env.example',b'WA_OWNER_EMAIL=owner@example.invalid'),[])
        self.assertEqual(inspect('connector/example.js',b'const limit = 100;'),[])


if __name__=='__main__':unittest.main()
