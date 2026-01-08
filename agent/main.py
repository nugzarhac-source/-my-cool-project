#!/usr/bin/env python3
"""
AI Resume Parser Agent
Automatically parses resume files and submits data to web form

Usage:
    python main.py <resume_file> <form_url> [--api-key KEY]

Examples:
    python main.py resume.pdf https://xxxx.ngrok.io
    python main.py resume.docx https://xxxx.ngrok.io --api-key sk-xxx
"""

import argparse
import os
import sys
import json
from pathlib import Path
from dotenv import load_dotenv

# Load .env file
load_dotenv()

# File parsers
def extract_text_from_txt(file_path: str) -> str:
    """Extract text from .txt file"""
    with open(file_path, 'r', encoding='utf-8') as f:
        return f.read()


def extract_text_from_pdf(file_path: str) -> str:
    """Extract text from .pdf file"""
    try:
        from PyPDF2 import PdfReader
        reader = PdfReader(file_path)
        text = ""
        for page in reader.pages:
            text += page.extract_text() + "\n"
        return text
    except ImportError:
        raise ImportError("PyPDF2 is required for PDF files. Install with: pip install PyPDF2")


def extract_text_from_docx(file_path: str) -> str:
    """Extract text from .docx file"""
    try:
        from docx import Document
        doc = Document(file_path)
        text = ""
        for para in doc.paragraphs:
            text += para.text + "\n"
        return text
    except ImportError:
        raise ImportError("python-docx is required for DOCX files. Install with: pip install python-docx")


def extract_text(file_path: str) -> str:
    """Extract text from resume file based on extension"""
    path = Path(file_path)
    extension = path.suffix.lower()

    if extension == '.txt':
        return extract_text_from_txt(file_path)
    elif extension == '.pdf':
        return extract_text_from_pdf(file_path)
    elif extension in ['.docx', '.doc']:
        return extract_text_from_docx(file_path)
    else:
        raise ValueError(f"Unsupported file format: {extension}. Supported: .txt, .pdf, .docx")


def main():
    parser = argparse.ArgumentParser(
        description="AI Resume Parser Agent - Parses resume and submits to web form"
    )
    parser.add_argument(
        "resume",
        help="Path to resume file (.txt, .pdf, or .docx)"
    )
    parser.add_argument(
        "form_url",
        help="URL of the form (e.g., https://xxxx.ngrok.io)"
    )
    parser.add_argument(
        "--api-key",
        help="OpenRouter API key (or set OPENROUTER_API_KEY env var)",
        default=os.getenv("OPENROUTER_API_KEY")
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Parse resume but don't submit to form"
    )
    parser.add_argument(
        "--verbose", "-v",
        action="store_true",
        help="Show detailed output"
    )

    args = parser.parse_args()

    # Validate API key
    if not args.api_key:
        print("Error: OpenRouter API key is required.")
        print("Set OPENROUTER_API_KEY environment variable or use --api-key flag")
        sys.exit(1)

    # Validate file exists
    if not os.path.exists(args.resume):
        print(f"Error: File not found: {args.resume}")
        sys.exit(1)

    print(f"Processing resume: {args.resume}")
    print("-" * 50)

    # Step 1: Extract text from file
    print("Step 1: Extracting text from file...")
    try:
        resume_text = extract_text(args.resume)
        if args.verbose:
            print(f"Extracted {len(resume_text)} characters")
            print("First 500 chars:")
            print(resume_text[:500])
            print("-" * 50)
    except Exception as e:
        print(f"Error extracting text: {e}")
        sys.exit(1)

    # Step 2: Parse with LLM
    print("Step 2: Analyzing resume with AI...")
    try:
        from llm_parser import parse_resume_with_llm
        parsed_data = parse_resume_with_llm(resume_text, args.api_key)
        print("Parsed data:")
        print(json.dumps(parsed_data, indent=2, ensure_ascii=False))
        print("-" * 50)
    except Exception as e:
        print(f"Error parsing resume: {e}")
        sys.exit(1)

    # Step 3: Format and submit
    if args.dry_run:
        print("Dry run - skipping form submission")
        return

    print("Step 3: Submitting to form...")
    try:
        from form_filler import format_data_for_form, submit_to_form
        formatted_data = format_data_for_form(parsed_data)
        result = submit_to_form(args.form_url, formatted_data)
        print("Success!")
        print(f"Response: {json.dumps(result, indent=2)}")
    except Exception as e:
        print(f"Error submitting form: {e}")
        sys.exit(1)

    print("-" * 50)
    print("Done! Resume processed and submitted successfully.")


if __name__ == "__main__":
    main()
