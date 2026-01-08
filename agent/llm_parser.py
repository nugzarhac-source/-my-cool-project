"""
LLM Parser module for extracting candidate data from resume text
Uses OpenRouter API with Claude 3 Haiku model
"""

import requests
import json
import os
from datetime import datetime

OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions"

def parse_resume_with_llm(resume_text: str, api_key: str) -> dict:
    """
    Parse resume text using LLM and extract structured candidate data.

    Args:
        resume_text: Raw text extracted from resume file
        api_key: OpenRouter API key

    Returns:
        Dictionary with candidate data
    """

    current_date = datetime.now().strftime("%d.%m.%Y")

    prompt = f"""Analyze this resume and extract the following information in JSON format.
If information is not found, use null or empty string.
Be precise and extract only what's explicitly mentioned.

IMPORTANT: Today's date is {current_date}. When calculating age from birth date, use this date.
For example, if birth date is 07.08.2007 and today is 06.01.2026, the person is 18 years old.

Required fields:
- position: The job position the candidate is applying for or their current/desired role
- city: City of residence
- salary: Salary expectations (number or range, include currency if mentioned)
- skills: List of key skills/technologies, comma-separated
- hasExperience: true if candidate has work experience, false otherwise
- companies: List of companies worked at in chronological order (format: "Company Name (years)")
- workPeriod: Total work experience duration (e.g., "5 years")
- isStudent: true if currently studying (check education dates), false otherwise
- age: Candidate's age calculated from birth date to today (number only). Calculate precisely!

Resume text:
{resume_text}

Respond with ONLY valid JSON, no other text. Example format:
{{"position": "Software Developer", "city": "Kyiv", "salary": "2000-3000 USD", "skills": "Python, JavaScript, React", "hasExperience": true, "companies": "Google (2020-2022), Meta (2022-2024)", "workPeriod": "4 years", "isStudent": false, "age": 28}}"""

    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "HTTP-Referer": "http://localhost:3000",
        "X-Title": "Resume Parser Agent"
    }

    payload = {
        "model": "anthropic/claude-3-haiku",
        "messages": [
            {
                "role": "user",
                "content": prompt
            }
        ],
        "temperature": 0.1,
        "max_tokens": 1000
    }

    try:
        response = requests.post(OPENROUTER_API_URL, headers=headers, json=payload, timeout=30)
        response.raise_for_status()

        result = response.json()
        content = result["choices"][0]["message"]["content"]

        # Clean up response - remove markdown code blocks if present
        content = content.strip()
        if content.startswith("```json"):
            content = content[7:]
        if content.startswith("```"):
            content = content[3:]
        if content.endswith("```"):
            content = content[:-3]
        content = content.strip()

        # Parse JSON
        candidate_data = json.loads(content)

        # Ensure all required fields exist
        required_fields = ["position", "city", "salary", "skills", "hasExperience",
                         "companies", "workPeriod", "isStudent", "age"]
        for field in required_fields:
            if field not in candidate_data:
                candidate_data[field] = "" if field not in ["hasExperience", "isStudent"] else False

        return candidate_data

    except requests.exceptions.RequestException as e:
        raise Exception(f"API request failed: {str(e)}")
    except json.JSONDecodeError as e:
        raise Exception(f"Failed to parse LLM response as JSON: {str(e)}\nResponse: {content}")


if __name__ == "__main__":
    # Test the parser
    test_resume = """
    John Doe
    Software Developer
    Kyiv, Ukraine
    Age: 28

    Education: Bachelor's in Computer Science, National University (2018)

    Experience:
    - Senior Developer at TechCorp (2022-2024)
    - Junior Developer at StartupXYZ (2019-2022)

    Skills: Python, JavaScript, React, Node.js, PostgreSQL, Docker

    Expected salary: 3000-4000 USD/month
    """

    api_key = os.getenv("OPENROUTER_API_KEY")
    if api_key:
        result = parse_resume_with_llm(test_resume, api_key)
        print(json.dumps(result, indent=2))
    else:
        print("Set OPENROUTER_API_KEY environment variable to test")
